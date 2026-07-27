'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const { db, initSchema } = require('./db');
const { appendLedger, verifyChain } = require('./ledger');
const { seedIfEmpty } = require('./seed');
const { startSimulator } = require('./simulator');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

initSchema();
seedIfEmpty();

const app = express();
app.use(express.json());

const projectId = () => db.prepare('SELECT project_id FROM project LIMIT 1').get().project_id;
const userByName = (name) =>
  name ? db.prepare('SELECT * FROM app_user WHERE full_name = ?').get(name) : null;
const nowIso = () => new Date().toISOString();

const wrap = (fn) => (req, res) => {
  try {
    fn(req, res);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err.message || err) });
  }
};

const objectRef = (r) => `${r.object_type}-${r.object_instance}`;

// ---------------------------------------------------------------- project
app.get('/api/project', wrap((req, res) => {
  const p = db.prepare('SELECT * FROM project LIMIT 1').get();
  const users = db.prepare('SELECT user_id, full_name, role, org FROM app_user ORDER BY user_id').all();
  res.json({ project_id: p.project_id, name: p.name, site: p.site, org_name: p.org_name, users });
}));

// ---------------------------------------------------------------- dashboard
app.get('/api/dashboard', wrap((req, res) => {
  const pid = projectId();
  const total = db.prepare('SELECT COUNT(*) c FROM design_point WHERE project_id = ?').get(pid).c;
  const stateRows = db.prepare('SELECT state, COUNT(*) c FROM mapping WHERE project_id = ? GROUP BY state').all(pid);
  const counts = { design_points: total, unmapped: 0, suggested: 0, proposed: 0, verified: 0, failed: 0, open_issues: 0 };
  for (const r of stateRows) counts[r.state] = r.c;
  counts.open_issues = db
    .prepare("SELECT COUNT(*) c FROM issue WHERE project_id = ? AND state != 'closed'").get(pid).c;

  const bySystem = db.prepare(
    `SELECT e.system, COUNT(*) total,
            SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END) verified,
            SUM(CASE WHEN m.state = 'proposed' THEN 1 ELSE 0 END) proposed
     FROM design_point dp
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     JOIN mapping m ON m.design_point_id = dp.design_point_id
     WHERE dp.project_id = ? GROUP BY e.system ORDER BY e.system`
  ).all(pid);

  const byType = db.prepare(
    `SELECT e.equipment_type AS type, COUNT(*) total,
            SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END) verified,
            SUM(CASE WHEN m.state = 'proposed' THEN 1 ELSE 0 END) proposed
     FROM design_point dp
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     JOIN mapping m ON m.design_point_id = dp.design_point_id
     WHERE dp.project_id = ? GROUP BY e.equipment_type ORDER BY e.equipment_type`
  ).all(pid);

  // Burn-up: per UTC day, cumulative verified (verify_pass events) and cumulative
  // proposed (ledger approvals minus mappings that left proposed via verification).
  const passes = db.prepare(
    "SELECT occurred_at FROM verification_event WHERE project_id = ? AND event_type = 'verify_pass' ORDER BY occurred_at"
  ).all(pid);
  const flow = db.prepare(
    `SELECT event_kind, created_at FROM ledger_event
     WHERE project_id = ? AND event_kind IN ('mapping_approved', 'mapping_assigned', 'verification')
     ORDER BY created_at`
  ).all(pid);
  const fmtDay = (isoDay) =>
    new Date(isoDay + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const byDay = new Map(); // isoDay -> {pass, approval, verification}
  const dayEntry = (k) => {
    if (!byDay.has(k)) byDay.set(k, { pass: 0, approval: 0, verification: 0 });
    return byDay.get(k);
  };
  for (const r of passes) dayEntry(r.occurred_at.slice(0, 10)).pass++;
  for (const r of flow) {
    const e = dayEntry(r.created_at.slice(0, 10));
    if (r.event_kind === 'verification') e.verification++;
    else e.approval++;
  }
  let cumPass = 0, cumAppr = 0, cumVer = 0;
  const burnup = [...byDay.keys()].sort().map((isoDay) => {
    const e = byDay.get(isoDay);
    cumPass += e.pass; cumAppr += e.approval; cumVer += e.verification;
    return { date: fmtDay(isoDay), verified: cumPass, proposed: Math.max(0, cumAppr - cumVer) };
  });

  const technicians = db.prepare(
    `SELECT u.full_name AS name, COUNT(*) AS verified_count
     FROM verification_event ve JOIN app_user u ON u.user_id = ve.actor_id
     WHERE ve.project_id = ? AND ve.event_type = 'verify_pass'
     GROUP BY u.user_id ORDER BY verified_count DESC`
  ).all(pid);

  res.json({
    counts,
    by_system: bySystem.map((r) => ({ system: r.system, total: r.total, verified: r.verified || 0, proposed: r.proposed || 0 })),
    by_equipment_type: byType.map((r) => ({ type: r.type, total: r.total, verified: r.verified || 0, proposed: r.proposed || 0 })),
    burnup,
    target_per_day: 4,
    technicians,
  });
}));

// ---------------------------------------------------------------- equipment
app.get('/api/equipment', wrap((req, res) => {
  const pid = projectId();
  const rows = db.prepare(
    `SELECT e.equipment_id, e.tag, e.equipment_type, e.system, e.location_path,
            COUNT(dp.design_point_id) AS total,
            SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END) AS verified,
            SUM(CASE WHEN m.state = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN m.state = 'proposed' THEN 1 ELSE 0 END) AS proposed,
            SUM(CASE WHEN m.state = 'suggested' THEN 1 ELSE 0 END) AS suggested,
            SUM(CASE WHEN m.state = 'unmapped' THEN 1 ELSE 0 END) AS unmapped
     FROM equipment e
     LEFT JOIN design_point dp ON dp.equipment_id = e.equipment_id
     LEFT JOIN mapping m ON m.design_point_id = dp.design_point_id
     WHERE e.project_id = ?
     GROUP BY e.equipment_id ORDER BY e.tag`
  ).all(pid);
  res.json(rows.map((r) => ({
    equipment_id: r.equipment_id, tag: r.tag, equipment_type: r.equipment_type,
    system: r.system, location_path: r.location_path,
    counts: {
      total: r.total || 0, verified: r.verified || 0, failed: r.failed || 0,
      proposed: r.proposed || 0, suggested: r.suggested || 0, unmapped: r.unmapped || 0,
    },
  })));
}));

// ---------------------------------------------------------------- design points
app.get('/api/design-points', wrap((req, res) => {
  const pid = projectId();
  const clauses = ['dp.project_id = ?'];
  const params = [pid];
  if (req.query.equipment_id) { clauses.push('dp.equipment_id = ?'); params.push(Number(req.query.equipment_id)); }
  if (req.query.state) { clauses.push('m.state = ?'); params.push(req.query.state); }
  const rows = db.prepare(
    `SELECT dp.design_point_id, dp.name, dp.description, dp.expected_type, dp.expected_units,
            e.tag AS equipment_tag, m.state, m.confidence,
            lp.live_point_id, lp.raw_name, ld.device_instance, lp.object_type, lp.object_instance
     FROM design_point dp
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     LEFT JOIN mapping m ON m.design_point_id = dp.design_point_id
     LEFT JOIN live_point lp ON lp.live_point_id = m.live_point_id
     LEFT JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY e.tag, dp.name`
  ).all(...params);
  res.json(rows.map((r) => ({
    design_point_id: r.design_point_id,
    equipment_tag: r.equipment_tag,
    name: r.name,
    description: r.description,
    expected_type: r.expected_type,
    expected_units: r.expected_units,
    state: r.state || 'unmapped',
    confidence: r.confidence,
    live_point: r.live_point_id
      ? { live_point_id: r.live_point_id, raw_name: r.raw_name, device_instance: r.device_instance, object_ref: objectRef(r) }
      : null,
  })));
}));

// ---------------------------------------------------------------- gateways
app.get('/api/gateways', wrap((req, res) => {
  const pid = projectId();
  const rows = db.prepare(
    `SELECT g.gateway_id, g.label, g.status, g.last_heartbeat,
            g.ot_segment, g.sw_version, g.ntp_status, g.queue_depth,
            (SELECT COUNT(*) FROM live_device d WHERE d.gateway_id = g.gateway_id) AS device_count,
            (SELECT COUNT(*) FROM live_point lp
              JOIN live_device d ON d.live_device_id = lp.live_device_id
              WHERE d.gateway_id = g.gateway_id) AS point_count
     FROM gateway g WHERE g.project_id = ? ORDER BY g.label`
  ).all(pid);
  res.json(rows);
}));

// ---------------------------------------------------------------- live points
app.get('/api/live-points', wrap((req, res) => {
  const q = (req.query.query || '').toLowerCase();
  const rows = db.prepare(
    `SELECT lp.live_point_id, lp.object_type, lp.object_instance, lp.raw_name, lp.raw_description,
            lp.normalized_units, lp.last_value_json,
            ld.device_instance, ld.vendor, ld.model,
            m.mapping_id, dp.name AS design_point_name
     FROM live_point lp
     JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     LEFT JOIN mapping m ON m.live_point_id = lp.live_point_id AND m.state != 'unmapped'
     LEFT JOIN design_point dp ON dp.design_point_id = m.design_point_id
     ORDER BY ld.device_instance, lp.object_type, lp.object_instance`
  ).all();
  const out = rows
    .filter((r) => !q || r.raw_name.toLowerCase().includes(q) || (r.raw_description || '').toLowerCase().includes(q))
    .map((r) => ({
      live_point_id: r.live_point_id,
      device_instance: r.device_instance,
      vendor: r.vendor,
      model: r.model,
      object_ref: objectRef(r),
      raw_name: r.raw_name,
      raw_description: r.raw_description,
      normalized_units: r.normalized_units,
      last_value: r.last_value_json ? JSON.parse(r.last_value_json) : null,
      mapped_to: r.design_point_name || null,
    }));
  res.json(out);
}));

// ---------------------------------------------------------------- mappings
function mappingQuery(where, params) {
  return db.prepare(
    `SELECT m.mapping_id, m.state, m.confidence, m.suggested_by, m.score_breakdown_json,
            dp.design_point_id, dp.name AS dp_name, dp.description AS dp_description,
            dp.expected_type, dp.expected_units, e.tag AS equipment_tag,
            lp.live_point_id, lp.raw_name, lp.raw_description, lp.normalized_units, lp.last_value_json,
            lp.object_type, lp.object_instance, ld.device_instance, ld.vendor, ld.model
     FROM mapping m
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     LEFT JOIN live_point lp ON lp.live_point_id = m.live_point_id
     LEFT JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     WHERE ${where}
     ORDER BY m.mapping_id`
  ).all(...params);
}

function mappingShape(r) {
  const sb = r.score_breakdown_json ? JSON.parse(r.score_breakdown_json) : {};
  return {
    mapping_id: r.mapping_id,
    state: r.state,
    confidence: r.confidence,
    suggested_by: r.suggested_by,
    score_breakdown: {
      token_sim: sb.token_sim ?? null,
      unit_match: sb.unit_match ?? null,
      type_match: sb.type_match ?? null,
      device_locality: sb.device_locality ?? null,
    },
    design_point: {
      design_point_id: r.design_point_id,
      name: r.dp_name,
      description: r.dp_description,
      expected_type: r.expected_type,
      expected_units: r.expected_units,
      equipment_tag: r.equipment_tag,
    },
    live_point: r.live_point_id
      ? {
          live_point_id: r.live_point_id,
          raw_name: r.raw_name,
          device_instance: r.device_instance,
          object_ref: objectRef(r),
          vendor: r.vendor,
          model: r.model,
          normalized_units: r.normalized_units,
          last_value: r.last_value_json ? JSON.parse(r.last_value_json) : null,
        }
      : null,
    candidates: Array.isArray(sb.candidates) ? sb.candidates : [],
  };
}

app.get('/api/mappings', wrap((req, res) => {
  const pid = projectId();
  const clauses = ['m.project_id = ?'];
  const params = [pid];
  if (req.query.state) { clauses.push('m.state = ?'); params.push(req.query.state); }
  if (req.query.tier === 'high') clauses.push('m.confidence >= 0.85');
  else if (req.query.tier === 'med') clauses.push('m.confidence >= 0.5 AND m.confidence < 0.85');
  else if (req.query.tier === 'low') clauses.push('m.confidence < 0.5');
  res.json(mappingQuery(clauses.join(' AND '), params).map(mappingShape));
}));

function getMappingOr404(id, res) {
  const rows = mappingQuery('m.mapping_id = ?', [Number(id)]);
  if (!rows.length) {
    res.status(404).json({ error: `mapping ${id} not found` });
    return null;
  }
  return rows[0];
}

app.post('/api/mappings/:id/approve', wrap((req, res) => {
  const r = getMappingOr404(req.params.id, res);
  if (!r) return;
  const actor = userByName(req.body && req.body.actor_name) || db.prepare("SELECT * FROM app_user WHERE role = 'cx_manager' LIMIT 1").get();
  const at = nowIso();
  db.prepare("UPDATE mapping SET state = 'proposed', approved_by = ?, approved_at = ? WHERE mapping_id = ?")
    .run(actor.user_id, at, r.mapping_id);
  appendLedger(projectId(), 'mapping_approved',
    { mapping_id: r.mapping_id, design_point: r.dp_name, approved_by: actor.full_name },
    `${actor.full_name} approved ${r.dp_name} → proposed`);
  res.json(mappingShape(mappingQuery('m.mapping_id = ?', [r.mapping_id])[0]));
}));

app.post('/api/mappings/:id/reject', wrap((req, res) => {
  const r = getMappingOr404(req.params.id, res);
  if (!r) return;
  const reason = (req.body && req.body.reason) || null;
  const actorName = (req.body && req.body.actor_name) || 'system';
  db.prepare("UPDATE mapping SET state = 'unmapped', live_point_id = NULL, confidence = NULL, approved_by = NULL, approved_at = NULL WHERE mapping_id = ?")
    .run(r.mapping_id);
  appendLedger(projectId(), 'mapping_rejected',
    { mapping_id: r.mapping_id, design_point: r.dp_name, reason, actor: actorName },
    `${actorName} rejected suggestion for ${r.dp_name}${reason ? `: ${reason}` : ''}`);
  res.json(mappingShape(mappingQuery('m.mapping_id = ?', [r.mapping_id])[0]));
}));

app.post('/api/mappings/:id/assign', wrap((req, res) => {
  const r = getMappingOr404(req.params.id, res);
  if (!r) return;
  const lpId = req.body && req.body.live_point_id;
  const lp = lpId ? db.prepare('SELECT * FROM live_point WHERE live_point_id = ?').get(lpId) : null;
  if (!lp) return res.status(400).json({ error: 'live_point_id missing or not found' });
  const actorName = (req.body && req.body.actor_name) || 'manual';
  db.prepare("UPDATE mapping SET live_point_id = ?, state = 'proposed', suggested_by = ? WHERE mapping_id = ?")
    .run(lp.live_point_id, `manual:${actorName}`, r.mapping_id);
  appendLedger(projectId(), 'mapping_assigned',
    { mapping_id: r.mapping_id, design_point: r.dp_name, live_point_id: lp.live_point_id, actor: actorName },
    `${actorName} manually mapped ${r.dp_name} → ${lp.raw_name}`);
  res.json(mappingShape(mappingQuery('m.mapping_id = ?', [r.mapping_id])[0]));
}));

// ---------------------------------------------------------------- work packages
app.get('/api/work-packages', wrap((req, res) => {
  const pid = projectId();
  const rows = db.prepare(
    `SELECT wp.package_id, wp.name, wp.status, wp.due_date, wp.scope_line, u.full_name AS assignee,
            COUNT(wi.mapping_id) AS total,
            SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END) AS done,
            SUM(CASE WHEN m.state = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM work_package wp
     LEFT JOIN app_user u ON u.user_id = wp.assignee_id
     LEFT JOIN work_item wi ON wi.package_id = wp.package_id
     LEFT JOIN mapping m ON m.mapping_id = wi.mapping_id
     WHERE wp.project_id = ?
     GROUP BY wp.package_id ORDER BY wp.package_id`
  ).all(pid);
  res.json(rows.map((r) => ({
    package_id: r.package_id, name: r.name, assignee: r.assignee, status: r.status,
    due_date: r.due_date, scope_line: r.scope_line,
    total: r.total || 0, done: r.done || 0, failed: r.failed || 0,
  })));
}));

app.get('/api/work-packages/:id/items', wrap((req, res) => {
  const rows = db.prepare(
    `SELECT wi.mapping_id, wi.sequence, m.state,
            e.tag AS equipment_tag, e.equipment_type, e.location_path,
            dp.name AS point_name, dp.description, dp.expected_type, dp.expected_units,
            lp.live_point_id, lp.raw_name AS live_raw_name, ld.device_instance,
            lp.object_type, lp.object_instance
     FROM work_item wi
     JOIN mapping m ON m.mapping_id = wi.mapping_id
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     LEFT JOIN live_point lp ON lp.live_point_id = m.live_point_id
     LEFT JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     WHERE wi.package_id = ? ORDER BY wi.sequence`
  ).all(Number(req.params.id));
  if (!rows.length) return res.status(404).json({ error: `work package ${req.params.id} not found or empty` });
  res.json(rows.map((r) => ({
    mapping_id: r.mapping_id,
    sequence: r.sequence,
    state: r.state,
    equipment_tag: r.equipment_tag,
    equipment_type: r.equipment_type,
    location_path: r.location_path,
    point_name: r.point_name,
    description: r.description,
    expected_type: r.expected_type,
    expected_units: r.expected_units,
    live_point_id: r.live_point_id,
    live_raw_name: r.live_raw_name,
    device_instance: r.device_instance,
    object_ref: r.live_point_id ? objectRef(r) : null,
  })));
}));

// ---------------------------------------------------------------- verification events
app.post('/api/events', wrap((req, res) => {
  const pid = projectId();
  const b = req.body || {};
  const { mapping_id, event_type, actor_name, client_event_uuid } = b;
  if (!mapping_id || !event_type || !client_event_uuid) {
    return res.status(400).json({ error: 'mapping_id, event_type and client_event_uuid are required' });
  }
  if (!['verify_pass', 'verify_fail'].includes(event_type)) {
    return res.status(400).json({ error: "event_type must be 'verify_pass' or 'verify_fail'" });
  }
  const dup = db.prepare('SELECT event_id, mapping_id FROM verification_event WHERE client_event_uuid = ?').get(client_event_uuid);
  if (dup) {
    const iss = db.prepare('SELECT issue_id, issue_number FROM issue WHERE opened_from_event = ?').get(dup.event_id);
    return res.json({ ok: true, duplicate: true, event_id: dup.event_id, ...(iss ? { issue_id: iss.issue_id, issue_number: iss.issue_number } : {}) });
  }
  const mapping = db.prepare('SELECT * FROM mapping WHERE mapping_id = ? AND project_id = ?').get(mapping_id, pid);
  if (!mapping) return res.status(404).json({ error: `mapping ${mapping_id} not found` });
  const actor = userByName(actor_name);
  const at = nowIso();
  const newState = event_type === 'verify_pass' ? 'verified' : 'failed';

  let result;
  const tx = db.transaction(() => {
    const eventId = db.prepare(
      `INSERT INTO verification_event
        (project_id, mapping_id, event_type, actor_id, occurred_at, recorded_value_json, reference_value_json, failure_reason, note, offline_captured, client_event_uuid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      pid, mapping_id, event_type, actor ? actor.user_id : null, at,
      b.recorded_value ? JSON.stringify(b.recorded_value) : null,
      b.reference_value ? JSON.stringify(b.reference_value) : null,
      b.failure_reason || null, b.note || null,
      b.offline_captured ? 1 : 0, client_event_uuid
    ).lastInsertRowid;

    db.prepare('UPDATE mapping SET state = ? WHERE mapping_id = ?').run(newState, mapping_id);

    const dpName = db.prepare('SELECT name FROM design_point WHERE design_point_id = ?').get(mapping.design_point_id).name;
    appendLedger(pid, 'verification',
      { mapping_id, event_id: eventId, result: event_type === 'verify_pass' ? 'pass' : 'fail', actor: actor_name || 'unknown', failure_reason: b.failure_reason || null },
      `${actor_name || 'unknown'} ${event_type === 'verify_pass' ? 'verified' : 'failed'} ${dpName}${b.failure_reason ? `: ${b.failure_reason}` : ''}`);

    let issueId = null, issueNumber = null;
    if (event_type === 'verify_fail') {
      const integrator = db.prepare("SELECT * FROM app_user WHERE role = 'integrator' LIMIT 1").get();
      issueNumber = db.prepare('SELECT COALESCE(MAX(issue_number), 0) + 1 AS n FROM issue WHERE project_id = ?').get(pid).n;
      issueId = db.prepare(
        `INSERT INTO issue (project_id, mapping_id, opened_from_event, state, assignee_id, opened_at, issue_number)
         VALUES (?, ?, ?, 'open', ?, ?, ?)`
      ).run(pid, mapping_id, eventId, integrator.user_id, at, issueNumber).lastInsertRowid;
      appendLedger(pid, 'issue_opened',
        { issue_id: issueId, issue_number: issueNumber, mapping_id, assignee: integrator.full_name },
        `Issue #${issueNumber} opened for ${dpName} → ${integrator.full_name}`);
    }
    result = { ok: true, event_id: eventId, issue_id: issueId, issue_number: issueNumber };
  });
  tx();
  res.json({ ok: result.ok, event_id: result.event_id, ...(result.issue_id ? { issue_id: result.issue_id, issue_number: result.issue_number } : {}) });
}));

// ---------------------------------------------------------------- issues
app.get('/api/issues', wrap((req, res) => {
  const pid = projectId();
  const rows = db.prepare(
    `SELECT i.issue_id, i.issue_number, i.state, i.opened_at, i.closed_at,
            u.full_name AS assignee,
            e.tag AS equipment_tag, dp.name AS point_name,
            ve.failure_reason, ve.note, ve.recorded_value_json, ve.reference_value_json,
            ou.full_name AS opened_by
     FROM issue i
     JOIN mapping m ON m.mapping_id = i.mapping_id
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     LEFT JOIN app_user u ON u.user_id = i.assignee_id
     LEFT JOIN verification_event ve ON ve.event_id = i.opened_from_event
     LEFT JOIN app_user ou ON ou.user_id = ve.actor_id
     WHERE i.project_id = ? ORDER BY i.opened_at DESC`
  ).all(pid);
  const now = Date.now();
  res.json(rows.map((r) => {
    const rec = r.recorded_value_json ? JSON.parse(r.recorded_value_json) : null;
    const ref = r.reference_value_json ? JSON.parse(r.reference_value_json) : null;
    return {
      issue_id: r.issue_id,
      issue_number: r.issue_number,
      state: r.state,
      equipment_tag: r.equipment_tag,
      point_name: r.point_name,
      failure_reason: r.failure_reason,
      note: r.note,
      assignee: r.assignee,
      opened_by: r.opened_by || null,
      evidence: {
        bms_value: rec && typeof rec.value !== 'undefined' ? rec.value : null,
        reference_value: ref && typeof ref.value !== 'undefined' ? ref.value : null,
        units: (rec && rec.units) || (ref && ref.units) || null,
      },
      opened_at: r.opened_at,
      age_hours: +((now - new Date(r.opened_at).getTime()) / 3600e3).toFixed(1),
    };
  }));
}));

app.post('/api/issues/:id/transition', wrap((req, res) => {
  const pid = projectId();
  const issue = db.prepare('SELECT * FROM issue WHERE issue_id = ? AND project_id = ?').get(Number(req.params.id), pid);
  if (!issue) return res.status(404).json({ error: `issue ${req.params.id} not found` });
  const to = req.body && req.body.to;
  if (!['open', 'acknowledged', 'ready_for_retest', 'closed'].includes(to)) {
    return res.status(400).json({ error: "to must be one of open|acknowledged|ready_for_retest|closed" });
  }
  const actorName = (req.body && req.body.actor_name) || 'unknown';
  const at = nowIso();
  db.transaction(() => {
    db.prepare('UPDATE issue SET state = ?, closed_at = CASE WHEN ? = \'closed\' THEN ? ELSE closed_at END WHERE issue_id = ?')
      .run(to, to, at, issue.issue_id);
    if (to === 'ready_for_retest') {
      db.prepare("UPDATE mapping SET state = 'proposed' WHERE mapping_id = ?").run(issue.mapping_id);
    }
    appendLedger(pid, 'issue_transition',
      { issue_id: issue.issue_id, issue_number: issue.issue_number, from: issue.state, to, actor: actorName },
      `Issue #${issue.issue_number} ${issue.state} → ${to} by ${actorName}`);
  })();
  res.json({ ok: true, issue_id: issue.issue_id, state: to });
}));

// ---------------------------------------------------------------- ledger
app.get('/api/ledger', wrap((req, res) => {
  const pid = projectId();
  const rows = db.prepare(
    'SELECT ledger_seq, event_kind, payload_json, chain_sha256, created_at FROM ledger_event WHERE project_id = ? ORDER BY ledger_seq ASC'
  ).all(pid);
  res.json(rows.map((r) => {
    let summary = '';
    try { summary = JSON.parse(r.payload_json).summary || ''; } catch { /* ignore */ }
    return { ledger_seq: r.ledger_seq, event_kind: r.event_kind, summary, chain_sha256: r.chain_sha256, created_at: r.created_at };
  }));
}));

app.get('/api/ledger/verify', wrap((req, res) => {
  const r = verifyChain(projectId());
  res.json({ valid: r.valid, entries: r.entries, head: r.head });
}));

// ---------------------------------------------------------------- static + SPA
app.use(express.static(PUBLIC_DIR));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  const index = path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(index)) return res.sendFile(index);
  res.status(200).send('CommissionOS API is running. Frontend (public/index.html) not yet built.');
});

// ---------------------------------------------------------------- http + ws
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/live' });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', message: 'CommissionOS live feed' }));
});
function broadcast(tick) {
  const msg = JSON.stringify(tick);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

const sim = startSimulator(broadcast);

server.listen(PORT, () => {
  console.log(`CommissionOS backend on http://localhost:${PORT} (simulating ${sim.pointCount} live points)`);
});

module.exports = { app, server };
