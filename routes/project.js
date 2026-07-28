'use strict';
/**
 * Project-scoped v1 API. Mounted at /api/v1/projects/:projectId behind
 * requireAuth + requireProject, so req.project and req.user.effectiveRole
 * are always set here. Actor identity always comes from the session
 * (spec C4) — request bodies never carry actor_name.
 *
 * Postgres notes vs the old SQLite server:
 *  - COUNT/SUM come back as int8 strings → cast ::int in SQL.
 *  - JSONB columns arrive already parsed (no JSON.parse).
 *  - TIMESTAMPTZ arrives as Date → normalized with iso() for the wire.
 */
const express = require('express');
const { query, withTransaction, isUniqueViolation } = require('../db');
const { appendLedger, verifyChain } = require('../ledger');
const { problem, requirePerm, hasPerm } = require('../auth/middleware');
const { rateLimit } = require('../lib/ratelimit');
const { suggestForProject } = require('../engine/suggest');

const router = express.Router({ mergeParams: true });

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const nowIso = () => new Date().toISOString();
const objectRef = (r) => `${r.object_type}-${r.object_instance}`;

/**
 * Path ids are ints. A non-numeric id must be a clean 404, not a Postgres
 * type error surfacing as 500 — returns null after answering.
 */
function intParam(req, res, name, label) {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n <= 0) {
    problem(res, 404, 'Not Found', `${label} ${req.params[name]} not found.`);
    return null;
  }
  return n;
}

/** Batch size cap: one request must not be able to hold the DB for minutes. */
const MAX_BATCH_EVENTS = 500;

class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
  }
}

/** Internal signal: this event was already recorded by a concurrent writer. */
class DuplicateEvent extends Error {}

// ------------------------------------------------------------- pagination
// Simple cursor pagination (spec §12): ?cursor=<id>&limit=<n>, default limit
// 200, max 1000. With no cursor params the plain array shape is preserved so
// the existing frontend keeps working.
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
// Hard ceiling applied even when the caller passes no pagination params, so a
// list endpoint can never materialize an entire pilot-scale table.
const HARD_CAP = 5000;

function pagination(req) {
  if (req.query.limit === undefined && req.query.cursor === undefined) return null;
  let limit = Number(req.query.limit === undefined ? DEFAULT_LIMIT : req.query.limit);
  if (!Number.isInteger(limit) || limit < 1) limit = DEFAULT_LIMIT;
  limit = Math.min(limit, MAX_LIMIT);
  const cursor = req.query.cursor === undefined ? null : Number(req.query.cursor);
  return { limit, cursor: Number.isInteger(cursor) && cursor > 0 ? cursor : null };
}

/**
 * next_cursor is only emitted when a further page is known to exist: callers
 * fetch limit+1 rows and pass the surplus flag, so an exact-multiple page does
 * not hand back a cursor that leads to an empty page.
 */
function paged(items, pg, idOf, hasMore) {
  return { items, next_cursor: hasMore && items.length ? idOf(items[items.length - 1]) : null };
}

/** Shared list runner: pagination when asked for, hard-capped array otherwise. */
async function listResponse(res, { pg, idOf, run }) {
  if (!pg) {
    const rows = await run(HARD_CAP, null);
    return res.json(rows);
  }
  const rows = await run(pg.limit + 1, pg.cursor);
  const hasMore = rows.length > pg.limit;
  return res.json(paged(hasMore ? rows.slice(0, pg.limit) : rows, pg, idOf, hasMore));
}

// ---------------------------------------------------------------- dashboard
router.get('/dashboard', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const total = (await query('SELECT COUNT(*)::int AS c FROM design_point WHERE project_id = $1', [pid])).rows[0].c;
  const stateRows = (await query('SELECT state, COUNT(*)::int AS c FROM mapping WHERE project_id = $1 GROUP BY state', [pid])).rows;
  const counts = { design_points: total, unmapped: 0, suggested: 0, proposed: 0, verified: 0, failed: 0, open_issues: 0 };
  for (const r of stateRows) counts[r.state] = r.c;
  counts.open_issues = (await query(
    "SELECT COUNT(*)::int AS c FROM issue WHERE project_id = $1 AND state != 'closed'", [pid]
  )).rows[0].c;

  const bySystem = (await query(
    `SELECT e.system, COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END), 0)::int AS verified,
            COALESCE(SUM(CASE WHEN m.state = 'proposed' THEN 1 ELSE 0 END), 0)::int AS proposed
     FROM design_point dp
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     JOIN mapping m ON m.design_point_id = dp.design_point_id
     WHERE dp.project_id = $1 GROUP BY e.system ORDER BY e.system`, [pid]
  )).rows;

  const byType = (await query(
    `SELECT e.equipment_type AS type, COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END), 0)::int AS verified,
            COALESCE(SUM(CASE WHEN m.state = 'proposed' THEN 1 ELSE 0 END), 0)::int AS proposed
     FROM design_point dp
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     JOIN mapping m ON m.design_point_id = dp.design_point_id
     WHERE dp.project_id = $1 GROUP BY e.equipment_type ORDER BY e.equipment_type`, [pid]
  )).rows;

  // Burn-up: per UTC day, cumulative verified (verify_pass events) and cumulative
  // proposed (ledger approvals minus mappings that left proposed via verification).
  const passes = (await query(
    "SELECT occurred_at FROM verification_event WHERE project_id = $1 AND event_type = 'verify_pass' ORDER BY occurred_at", [pid]
  )).rows;
  const flow = (await query(
    `SELECT event_kind, created_at FROM ledger_event
     WHERE project_id = $1 AND event_kind IN ('mapping_approved', 'mapping_assigned', 'verification')
     ORDER BY created_at`, [pid]
  )).rows;
  const fmtDay = (isoDay) =>
    new Date(isoDay + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const byDay = new Map(); // isoDay -> {pass, approval, verification}
  const dayEntry = (k) => {
    if (!byDay.has(k)) byDay.set(k, { pass: 0, approval: 0, verification: 0 });
    return byDay.get(k);
  };
  for (const r of passes) dayEntry(iso(r.occurred_at).slice(0, 10)).pass++;
  for (const r of flow) {
    const e = dayEntry(iso(r.created_at).slice(0, 10));
    if (r.event_kind === 'verification') e.verification++;
    else e.approval++;
  }
  let cumPass = 0, cumAppr = 0, cumVer = 0;
  const burnup = [...byDay.keys()].sort().map((isoDay) => {
    const e = byDay.get(isoDay);
    cumPass += e.pass; cumAppr += e.approval; cumVer += e.verification;
    return { date: fmtDay(isoDay), verified: cumPass, proposed: Math.max(0, cumAppr - cumVer) };
  });

  const technicians = (await query(
    `SELECT u.full_name AS name, COUNT(*)::int AS verified_count
     FROM verification_event ve JOIN app_user u ON u.user_id = ve.actor_id
     WHERE ve.project_id = $1 AND ve.event_type = 'verify_pass'
     GROUP BY u.user_id ORDER BY verified_count DESC`, [pid]
  )).rows;

  res.json({
    counts,
    by_system: bySystem.map((r) => ({ system: r.system, total: r.total, verified: r.verified, proposed: r.proposed })),
    by_equipment_type: byType.map((r) => ({ type: r.type, total: r.total, verified: r.verified, proposed: r.proposed })),
    burnup,
    target_per_day: 4,
    technicians,
  });
}));

// ---------------------------------------------------------------- equipment
router.get('/equipment', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const pg = pagination(req);
  const { rows } = await query(
    `SELECT e.equipment_id, e.tag, e.equipment_type, e.system, e.location_path,
            COUNT(dp.design_point_id)::int AS total,
            COALESCE(SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END), 0)::int AS verified,
            COALESCE(SUM(CASE WHEN m.state = 'failed' THEN 1 ELSE 0 END), 0)::int AS failed,
            COALESCE(SUM(CASE WHEN m.state = 'proposed' THEN 1 ELSE 0 END), 0)::int AS proposed,
            COALESCE(SUM(CASE WHEN m.state = 'suggested' THEN 1 ELSE 0 END), 0)::int AS suggested,
            COALESCE(SUM(CASE WHEN m.state = 'unmapped' THEN 1 ELSE 0 END), 0)::int AS unmapped
     FROM equipment e
     LEFT JOIN design_point dp ON dp.equipment_id = e.equipment_id
     LEFT JOIN mapping m ON m.design_point_id = dp.design_point_id
     WHERE e.project_id = $1 AND ($2::int IS NULL OR e.equipment_id > $2)
     GROUP BY e.equipment_id ORDER BY ${pg ? 'e.equipment_id' : 'e.tag'} LIMIT $3`,
    [pid, pg ? pg.cursor : null, pg ? pg.limit + 1 : HARD_CAP]
  );
  const items = rows.map((r) => ({
    equipment_id: r.equipment_id, tag: r.tag, equipment_type: r.equipment_type,
    system: r.system, location_path: r.location_path,
    counts: {
      total: r.total, verified: r.verified, failed: r.failed,
      proposed: r.proposed, suggested: r.suggested, unmapped: r.unmapped,
    },
  }));
  if (!pg) return res.json(items);
  const hasMore = items.length > pg.limit;
  res.json(paged(hasMore ? items.slice(0, pg.limit) : items, pg, (i) => i.equipment_id, hasMore));
}));

// ---------------------------------------------------------------- design points
router.get('/design-points', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const pg = pagination(req);
  const clauses = ['dp.project_id = $1'];
  const params = [pid];
  if (req.query.equipment_id) { clauses.push(`dp.equipment_id = $${params.length + 1}`); params.push(Number(req.query.equipment_id)); }
  if (req.query.state) { clauses.push(`m.state = $${params.length + 1}`); params.push(req.query.state); }
  let orderBy = 'ORDER BY e.tag, dp.name';
  if (pg) {
    if (pg.cursor) { clauses.push(`dp.design_point_id > $${params.length + 1}`); params.push(pg.cursor); }
    orderBy = 'ORDER BY dp.design_point_id';
    params.push(pg.limit + 1); // +1 probes for a further page
  } else {
    params.push(HARD_CAP);
  }
  const { rows } = await query(
    `SELECT dp.design_point_id, dp.name, dp.description, dp.expected_type, dp.expected_units,
            e.tag AS equipment_tag, m.state, m.confidence,
            lp.live_point_id, lp.raw_name, ld.device_instance, lp.object_type, lp.object_instance
     FROM design_point dp
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     LEFT JOIN mapping m ON m.design_point_id = dp.design_point_id
     LEFT JOIN live_point lp ON lp.live_point_id = m.live_point_id
     LEFT JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     WHERE ${clauses.join(' AND ')}
     ${orderBy} LIMIT $${params.length}`,
    params
  );
  const items = rows.map((r) => ({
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
  }));
  if (!pg) return res.json(items);
  const hasMore = items.length > pg.limit;
  res.json(paged(hasMore ? items.slice(0, pg.limit) : items, pg, (i) => i.design_point_id, hasMore));
}));

// ---------------------------------------------------------------- gateways
router.get('/gateways', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const { rows } = await query(
    `SELECT g.gateway_id, g.label, g.status, g.last_heartbeat,
            g.ot_segment, g.sw_version, g.ntp_status, g.queue_depth,
            (SELECT COUNT(*)::int FROM live_device d WHERE d.gateway_id = g.gateway_id) AS device_count,
            (SELECT COUNT(*)::int FROM live_point lp
              JOIN live_device d ON d.live_device_id = lp.live_device_id
              WHERE d.gateway_id = g.gateway_id) AS point_count
     FROM gateway g WHERE g.project_id = $1 ORDER BY g.label LIMIT $2`, [pid, HARD_CAP]
  );
  res.json(rows.map((r) => ({ ...r, last_heartbeat: iso(r.last_heartbeat) })));
}));

// ---------------------------------------------------------------- live points
router.get('/live-points', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const pg = pagination(req);
  const q = (req.query.query || '').toLowerCase();
  const { rows } = await query(
    `SELECT lp.live_point_id, lp.object_type, lp.object_instance, lp.raw_name, lp.raw_description,
            lp.normalized_units, lp.last_value_json,
            ld.device_instance, ld.vendor, ld.model,
            m.mapping_id, dp.name AS design_point_name
     FROM live_point lp
     JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     JOIN gateway g ON g.gateway_id = ld.gateway_id AND g.project_id = $1
     LEFT JOIN mapping m ON m.live_point_id = lp.live_point_id AND m.state != 'unmapped'
     LEFT JOIN design_point dp ON dp.design_point_id = m.design_point_id
     WHERE ($2::text = '' OR lower(lp.raw_name) LIKE '%' || $2 || '%'
            OR lower(COALESCE(lp.raw_description, '')) LIKE '%' || $2 || '%')
       AND ($3::int IS NULL OR lp.live_point_id > $3)
     ORDER BY ${pg ? 'lp.live_point_id' : 'ld.device_instance, lp.object_type, lp.object_instance'}
     LIMIT $4`,
    [pid, q, pg ? pg.cursor : null, pg ? pg.limit + 1 : HARD_CAP]
  );
  const out = rows
    .map((r) => ({
      live_point_id: r.live_point_id,
      device_instance: r.device_instance,
      vendor: r.vendor,
      model: r.model,
      object_ref: objectRef(r),
      raw_name: r.raw_name,
      raw_description: r.raw_description,
      normalized_units: r.normalized_units,
      last_value: r.last_value_json || null, // JSONB → already parsed
      mapped_to: r.design_point_name || null,
    }));
  if (!pg) return res.json(out);
  const hasMore = out.length > pg.limit;
  res.json(paged(hasMore ? out.slice(0, pg.limit) : out, pg, (i) => i.live_point_id, hasMore));
}));

// ---------------------------------------------------------------- mappings
/**
 * On-demand engine re-scoring (spec B2). Optional body {equipment_id} scopes
 * the run to one equipment. Never touches proposed/verified/failed mappings.
 */
router.post('/mappings/suggest', requirePerm('mappings.review'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const equipmentId = req.body && req.body.equipment_id != null ? Number(req.body.equipment_id) : null;
  if (equipmentId != null && !Number.isInteger(equipmentId)) {
    return problem(res, 400, 'Bad Request', 'equipment_id must be an integer.');
  }
  const result = await withTransaction((client) =>
    suggestForProject(client, pid, { scope: equipmentId ? { equipment_id: equipmentId } : undefined })
  );
  res.json(result);
}));

/**
 * Learning-loop capture (spec B4): every approve/reject/manual-assign also
 * persists a match_label row (full feature vector + outcome) in the same
 * transaction as the mutation. r is the pre-mutation mappingQuery row.
 */
async function insertMatchLabel(client, pid, r, outcome, actorId, livePointId) {
  // live_point_id is stored explicitly: reject() nulls it on the mapping in
  // this same transaction, and "which live point was rejected" is the whole
  // value of the label for a future ranker.
  await client.query(
    `INSERT INTO match_label (project_id, mapping_id, live_point_id, feature_json, outcome, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      pid,
      r.mapping_id,
      livePointId === undefined ? r.live_point_id || null : livePointId,
      {
        confidence: r.confidence,
        score_breakdown: r.score_breakdown_json || null,
        state_before: r.state,
        suggested_by: r.suggested_by || null,
      },
      outcome,
      actorId,
    ]
  );
}

/**
 * Re-read a mapping FOR UPDATE inside the transaction and require it to still
 * be in an expected state. The pre-read used to build the response happens on
 * a pooled connection, so without this a concurrent verify could be silently
 * overwritten — and the ledger would record a transition that never happened.
 */
async function lockMapping(client, mappingId, pid, allowedStates) {
  const { rows } = await client.query(
    'SELECT mapping_id, state, live_point_id FROM mapping WHERE mapping_id = $1 AND project_id = $2 FOR UPDATE',
    [mappingId, pid]
  );
  if (!rows.length) throw new HttpError(404, `mapping ${mappingId} not found`);
  if (allowedStates && !allowedStates.includes(rows[0].state)) {
    throw new HttpError(409, `mapping ${mappingId} is '${rows[0].state}'; it changed since it was loaded.`);
  }
  return rows[0];
}

/** Turn HttpError into problem+json; rethrow anything else. */
function sendHttpError(res, err) {
  if (!(err instanceof HttpError)) return false;
  const title = err.status === 404 ? 'Not Found' : err.status === 409 ? 'Conflict' : 'Bad Request';
  problem(res, err.status, title, err.message);
  return true;
}

async function mappingQuery(where, params, suffix = '') {
  const { rows } = await query(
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
     ORDER BY m.mapping_id${suffix}`,
    params
  );
  return rows;
}

function mappingShape(r) {
  const sb = r.score_breakdown_json || {}; // JSONB → already parsed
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
          last_value: r.last_value_json || null,
        }
      : null,
    candidates: Array.isArray(sb.candidates) ? sb.candidates : [],
  };
}

router.get('/mappings', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const pg = pagination(req);
  const clauses = ['m.project_id = $1'];
  const params = [pid];
  if (req.query.state) { clauses.push(`m.state = $${params.length + 1}`); params.push(req.query.state); }
  if (req.query.tier === 'high') clauses.push('m.confidence >= 0.85');
  else if (req.query.tier === 'med') clauses.push('m.confidence >= 0.5 AND m.confidence < 0.85');
  else if (req.query.tier === 'low') clauses.push('m.confidence < 0.5');
  if (pg) {
    if (pg.cursor) { clauses.push(`m.mapping_id > $${params.length + 1}`); params.push(pg.cursor); }
    params.push(pg.limit + 1);
  } else {
    params.push(HARD_CAP);
  }
  const rows = await mappingQuery(clauses.join(' AND '), params, ` LIMIT $${params.length}`);
  const items = rows.map(mappingShape);
  if (!pg) return res.json(items);
  const hasMore = items.length > pg.limit;
  res.json(paged(hasMore ? items.slice(0, pg.limit) : items, pg, (i) => i.mapping_id, hasMore));
}));

async function getMappingOr404(req, res) {
  const id = intParam(req, res, 'id', 'Mapping');
  if (id == null) return null;
  const rows = await mappingQuery('m.mapping_id = $1 AND m.project_id = $2', [id, req.project.project_id]);
  if (!rows.length) {
    problem(res, 404, 'Not Found', `Mapping ${id} not found.`);
    return null;
  }
  return rows[0];
}

// A review decision only makes sense on a mapping the engine (or a manual
// assign) has actually put in front of the reviewer.
const REVIEWABLE = ['unmapped', 'suggested', 'proposed'];

router.post('/mappings/:id/approve', requirePerm('mappings.review'), ah(async (req, res) => {
  const r = await getMappingOr404(req, res);
  if (!r) return;
  const pid = req.project.project_id;
  const actor = req.user;
  const at = nowIso();
  try {
    await withTransaction(async (client) => {
      const locked = await lockMapping(client, r.mapping_id, pid, ['suggested', 'proposed']);
      await client.query(
        "UPDATE mapping SET state = 'proposed', approved_by = $1, approved_at = $2 WHERE mapping_id = $3",
        [actor.user_id, at, r.mapping_id]
      );
      await insertMatchLabel(client, pid, r, 'approved', actor.user_id, locked.live_point_id);
      await appendLedger(client, pid, 'mapping_approved',
        { mapping_id: r.mapping_id, design_point: r.dp_name, approved_by: actor.full_name },
        `${actor.full_name} approved ${r.dp_name} → proposed`);
    });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    throw err;
  }
  res.json(mappingShape((await mappingQuery('m.mapping_id = $1', [r.mapping_id]))[0]));
}));

router.post('/mappings/:id/reject', requirePerm('mappings.review'), ah(async (req, res) => {
  const r = await getMappingOr404(req, res);
  if (!r) return;
  const pid = req.project.project_id;
  const reason = (req.body && req.body.reason) || null;
  const actor = req.user;
  try {
    await withTransaction(async (client) => {
      const locked = await lockMapping(client, r.mapping_id, pid, REVIEWABLE);
      // score_breakdown_json is cleared too: leaving it behind left an
      // 'unmapped' mapping advertising candidates for a live point it no
      // longer referenced, which the workbench then rendered.
      await client.query(
        `UPDATE mapping SET state = 'unmapped', live_point_id = NULL, confidence = NULL,
                score_breakdown_json = NULL, suggested_by = NULL, approved_by = NULL, approved_at = NULL
          WHERE mapping_id = $1`,
        [r.mapping_id]
      );
      await insertMatchLabel(client, pid, r, 'rejected', actor.user_id, locked.live_point_id);
      await appendLedger(client, pid, 'mapping_rejected',
        { mapping_id: r.mapping_id, design_point: r.dp_name, reason, actor: actor.full_name },
        `${actor.full_name} rejected suggestion for ${r.dp_name}${reason ? `: ${reason}` : ''}`);
    });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    throw err;
  }
  res.json(mappingShape((await mappingQuery('m.mapping_id = $1', [r.mapping_id]))[0]));
}));

router.post('/mappings/:id/assign', requirePerm('mappings.review'), ah(async (req, res) => {
  const r = await getMappingOr404(req, res);
  if (!r) return;
  const pid = req.project.project_id;
  const lpId = Number(req.body && req.body.live_point_id);
  const { rows: lpRows } = Number.isInteger(lpId)
    ? await query(
        `SELECT lp.* FROM live_point lp
         JOIN live_device ld ON ld.live_device_id = lp.live_device_id
         JOIN gateway g ON g.gateway_id = ld.gateway_id
         WHERE lp.live_point_id = $1 AND g.project_id = $2`,
        [lpId, pid]
      )
    : { rows: [] };
  const lp = lpRows[0];
  if (!lp) return problem(res, 400, 'Bad Request', 'live_point_id missing or not found');
  const actor = req.user;
  try {
    await withTransaction(async (client) => {
      await lockMapping(client, r.mapping_id, pid, REVIEWABLE);
      // One live point backs at most one design point. Free any other mapping
      // still holding it (only ever a tentative suggestion — locked states are
      // excluded), then claim it.
      await client.query(
        `UPDATE mapping SET state = 'unmapped', live_point_id = NULL, confidence = NULL,
                score_breakdown_json = NULL, suggested_by = NULL
          WHERE project_id = $1 AND live_point_id = $2 AND mapping_id <> $3
            AND state NOT IN ('proposed', 'verified', 'failed')`,
        [pid, lp.live_point_id, r.mapping_id]
      );
      await client.query(
        "UPDATE mapping SET live_point_id = $1, state = 'proposed', suggested_by = $2 WHERE mapping_id = $3",
        [lp.live_point_id, `manual:${actor.full_name}`, r.mapping_id]
      );
      await insertMatchLabel(client, pid, r, 'assigned', actor.user_id, lp.live_point_id);
      await appendLedger(client, pid, 'mapping_assigned',
        { mapping_id: r.mapping_id, design_point: r.dp_name, live_point_id: lp.live_point_id, actor: actor.full_name },
        `${actor.full_name} manually mapped ${r.dp_name} → ${lp.raw_name}`);
    });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    if (isUniqueViolation(err)) {
      return problem(res, 409, 'Conflict', 'That live point is already mapped to another design point.');
    }
    throw err;
  }
  res.json(mappingShape((await mappingQuery('m.mapping_id = $1', [r.mapping_id]))[0]));
}));

// ---------------------------------------------------------------- work packages
router.get('/work-packages', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const { rows } = await query(
    `SELECT wp.package_id, wp.name, wp.status, wp.due_date, wp.scope_line, u.full_name AS assignee,
            COUNT(wi.mapping_id)::int AS total,
            COALESCE(SUM(CASE WHEN m.state = 'verified' THEN 1 ELSE 0 END), 0)::int AS done,
            COALESCE(SUM(CASE WHEN m.state = 'failed' THEN 1 ELSE 0 END), 0)::int AS failed
     FROM work_package wp
     LEFT JOIN app_user u ON u.user_id = wp.assignee_id
     LEFT JOIN work_item wi ON wi.package_id = wp.package_id
     LEFT JOIN mapping m ON m.mapping_id = wi.mapping_id
     WHERE wp.project_id = $1
     GROUP BY wp.package_id, u.full_name ORDER BY wp.package_id LIMIT $2`, [pid, HARD_CAP]
  );
  res.json(rows.map((r) => ({
    package_id: r.package_id, name: r.name, assignee: r.assignee, status: r.status,
    due_date: r.due_date ? iso(r.due_date).slice(0, 10) : null, scope_line: r.scope_line,
    total: r.total, done: r.done, failed: r.failed,
  })));
}));

router.get('/work-packages/:id/items', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const pkgId = intParam(req, res, 'id', 'Work package');
  if (pkgId == null) return;
  const { rows } = await query(
    `SELECT wi.mapping_id, wi.sequence, m.state,
            e.tag AS equipment_tag, e.equipment_type, e.location_path,
            dp.name AS point_name, dp.description, dp.expected_type, dp.expected_units,
            lp.live_point_id, lp.raw_name AS live_raw_name, ld.device_instance,
            lp.object_type, lp.object_instance
     FROM work_item wi
     JOIN work_package wp ON wp.package_id = wi.package_id AND wp.project_id = $2
     JOIN mapping m ON m.mapping_id = wi.mapping_id
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     LEFT JOIN live_point lp ON lp.live_point_id = m.live_point_id
     LEFT JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     WHERE wi.package_id = $1 ORDER BY wi.sequence LIMIT $3`,
    [pkgId, pid, HARD_CAP]
  );
  if (!rows.length) return problem(res, 404, 'Not Found', `Work package ${pkgId} not found or empty.`);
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
/**
 * Process one verification event exactly like the old single-event endpoint:
 * idempotent on client_event_uuid, mapping state flip, ledger append, and
 * issue creation on verify_fail — all inside one transaction. Throws
 * HttpError for validation failures.
 */
/** Look up an already-recorded event by its client uuid, scoped to project. */
async function duplicateResult(run, pid, clientEventUuid) {
  const dup = await run(
    'SELECT event_id FROM verification_event WHERE project_id = $1 AND client_event_uuid = $2',
    [pid, clientEventUuid]
  );
  if (!dup.rows.length) return null;
  const iss = await run(
    'SELECT issue_id, issue_number FROM issue WHERE opened_from_event = $1',
    [dup.rows[0].event_id]
  );
  return {
    ok: true,
    duplicate: true,
    event_id: dup.rows[0].event_id,
    ...(iss.rows.length ? { issue_id: iss.rows[0].issue_id, issue_number: iss.rows[0].issue_number } : {}),
  };
}

async function processEvent(pid, b, actor, packageId) {
  const { mapping_id, event_type, client_event_uuid } = b || {};
  if (!mapping_id || !event_type || !client_event_uuid) {
    throw new HttpError(400, 'mapping_id, event_type and client_event_uuid are required');
  }
  if (!Number.isInteger(Number(mapping_id))) {
    throw new HttpError(400, 'mapping_id must be an integer');
  }
  if (!['verify_pass', 'verify_fail'].includes(event_type)) {
    throw new HttpError(400, "event_type must be 'verify_pass' or 'verify_fail'");
  }

  // Fast path: already recorded. The authoritative check is the INSERT below —
  // this one only saves a transaction on the common replay.
  const early = await duplicateResult(query, pid, client_event_uuid);
  if (early) return early;

  const at = nowIso();
  const newState = event_type === 'verify_pass' ? 'verified' : 'failed';
  try {
    return await withTransaction(async (client) => {
      // The mapping is read (and locked) inside the transaction so its state
      // cannot change under us, and must belong to the work package being
      // worked: a technician may only verify points that are actually in the
      // package they opened (spec C2 "verify/fail *assigned* points").
      const { rows: mRows } = await client.query(
        `SELECT m.* FROM mapping m
           JOIN work_item wi ON wi.mapping_id = m.mapping_id AND wi.package_id = $3
          WHERE m.mapping_id = $1 AND m.project_id = $2
          FOR UPDATE OF m`,
        [mapping_id, pid, packageId]
      );
      const mapping = mRows[0];
      if (!mapping) throw new HttpError(404, `mapping ${mapping_id} is not in work package ${packageId}`);

      const { rows: evRows } = await client.query(
        `INSERT INTO verification_event
        (project_id, mapping_id, event_type, actor_id, occurred_at, recorded_value_json, reference_value_json, failure_reason, note, offline_captured, client_event_uuid)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (project_id, client_event_uuid) DO NOTHING
       RETURNING event_id`,
        [
          pid, mapping_id, event_type, actor.user_id, at,
          b.recorded_value || null,
          b.reference_value || null,
          b.failure_reason || null, b.note || null,
          !!b.offline_captured, client_event_uuid,
        ]
      );
      // Lost a concurrent replay race: the other writer owns this event.
      if (!evRows.length) throw new DuplicateEvent();
      const eventId = evRows[0].event_id;
    await client.query('UPDATE mapping SET state = $1 WHERE mapping_id = $2', [newState, mapping_id]);

    const { rows: dpRows } = await client.query(
      'SELECT name FROM design_point WHERE design_point_id = $1', [mapping.design_point_id]
    );
    const dpName = dpRows[0].name;
    await appendLedger(client, pid, 'verification',
      { mapping_id, event_id: eventId, result: event_type === 'verify_pass' ? 'pass' : 'fail', actor: actor.full_name, failure_reason: b.failure_reason || null },
      `${actor.full_name} ${event_type === 'verify_pass' ? 'verified' : 'failed'} ${dpName}${b.failure_reason ? `: ${b.failure_reason}` : ''}`);

    let issueId = null, issueNumber = null;
    if (event_type === 'verify_fail') {
      const { rows: intRows } = await client.query(
        "SELECT u.user_id, u.full_name FROM app_user u JOIN project_member pm ON pm.user_id = u.user_id WHERE pm.project_id = $1 AND pm.role = 'integrator' ORDER BY u.user_id LIMIT 1",
        [pid]
      );
      const integrator = intRows[0] || null;
      const { rows: nRows } = await client.query(
        'SELECT COALESCE(MAX(issue_number), 0) + 1 AS n FROM issue WHERE project_id = $1', [pid]
      );
      issueNumber = nRows[0].n;
      const { rows: iRows } = await client.query(
        `INSERT INTO issue (project_id, mapping_id, opened_from_event, state, assignee_id, opened_at, issue_number)
         VALUES ($1, $2, $3, 'open', $4, $5, $6) RETURNING issue_id`,
        [pid, mapping_id, eventId, integrator ? integrator.user_id : null, at, issueNumber]
      );
      issueId = iRows[0].issue_id;
      await appendLedger(client, pid, 'issue_opened',
        { issue_id: issueId, issue_number: issueNumber, mapping_id, assignee: integrator ? integrator.full_name : null },
        `Issue #${issueNumber} opened for ${dpName} → ${integrator ? integrator.full_name : 'unassigned'}`);
    }
      return { ok: true, event_id: eventId, ...(issueId ? { issue_id: issueId, issue_number: issueNumber } : {}) };
    });
  } catch (err) {
    // Concurrent replay of the same offline event (the PWA retrying a flaky
    // flush, or two devices draining one queue) must resolve as a duplicate,
    // never a 500 the client would re-queue forever.
    if (err instanceof DuplicateEvent || isUniqueViolation(err)) {
      const dup = await duplicateResult(query, pid, client_event_uuid);
      if (dup) return dup;
    }
    throw err;
  }
}

/** Loads the work package, enforcing project scope and (for technicians) assignment. */
async function loadPackage(req, res) {
  const id = intParam(req, res, 'id', 'Work package');
  if (id == null) return null;
  const { rows } = await query(
    'SELECT package_id, assignee_id FROM work_package WHERE package_id = $1 AND project_id = $2',
    [id, req.project.project_id]
  );
  if (!rows.length) {
    problem(res, 404, 'Not Found', `Work package ${id} not found.`);
    return null;
  }
  // A technician works their own packages; a cx_manager may work any.
  const role = req.user.effectiveRole || req.user.role;
  if (role === 'technician' && rows[0].assignee_id !== req.user.user_id) {
    problem(res, 403, 'Forbidden', 'This work package is assigned to another technician.');
    return null;
  }
  return rows[0];
}

// Single event (actor comes from the session).
router.post('/work-packages/:id/events', requirePerm('events.verify'), ah(async (req, res) => {
  const pkg = await loadPackage(req, res);
  if (!pkg) return;
  try {
    res.json(await processEvent(req.project.project_id, req.body || {}, req.user, pkg.package_id));
  } catch (err) {
    if (err instanceof HttpError) return problem(res, err.status, err.status === 404 ? 'Not Found' : 'Bad Request', err.message);
    throw err;
  }
}));

// Batch variant (spec §12): {events: [...]} → per-event results, each processed
// like the single endpoint (including client_event_uuid idempotency).
// The literal ':batch' is escaped: in Express 5 an unescaped ':batch' is a
// path PARAMETER, which made '/events-anything' hit this handler.
router.post('/work-packages/:id/events\\:batch', requirePerm('events.verify'), ah(async (req, res) => {
  const pkg = await loadPackage(req, res);
  if (!pkg) return;
  const events = req.body && req.body.events;
  if (!Array.isArray(events)) {
    return problem(res, 400, 'Bad Request', 'events must be an array.');
  }
  if (events.length > MAX_BATCH_EVENTS) {
    return problem(res, 413, 'Payload Too Large', `A batch may contain at most ${MAX_BATCH_EVENTS} events.`);
  }
  const results = [];
  for (const ev of events) {
    try {
      results.push(await processEvent(req.project.project_id, ev || {}, req.user, pkg.package_id));
    } catch (err) {
      if (err instanceof HttpError) {
        results.push({ ok: false, status: err.status, error: err.message });
      } else {
        throw err;
      }
    }
  }
  res.json({ results });
}));

// ---------------------------------------------------------------- issues
router.get('/issues', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const { rows } = await query(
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
     WHERE i.project_id = $1 ORDER BY i.opened_at DESC LIMIT $2`, [pid, HARD_CAP]
  );
  const now = Date.now();
  res.json(rows.map((r) => {
    const rec = r.recorded_value_json || null; // JSONB → already parsed
    const ref = r.reference_value_json || null;
    const openedAt = iso(r.opened_at);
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
      opened_at: openedAt,
      age_hours: +((now - new Date(openedAt).getTime()) / 3600e3).toFixed(1),
    };
  }));
}));

/**
 * Issue lifecycle (spec F-5). Reopening a closed issue is a cx_manager action
 * — an integrator moving closed → open would reverse a sign-off decision.
 */
const ISSUE_TRANSITIONS = {
  open: ['acknowledged', 'closed'],
  acknowledged: ['ready_for_retest', 'closed'],
  ready_for_retest: ['acknowledged', 'closed'],
  closed: ['open'],
};

router.post('/issues/:id/transition', (req, res, next) => {
  const to = req.body && req.body.to;
  if (!['open', 'acknowledged', 'ready_for_retest', 'closed'].includes(to)) {
    return problem(res, 400, 'Bad Request', 'to must be one of open|acknowledged|ready_for_retest|closed');
  }
  // Closing and reopening are cx_manager decisions (transitioning *to* 'open'
  // is only ever a reopen — issues are created 'open' by a failed verify).
  // Acknowledge / ready-for-retest are the integrator's lane.
  const perm = to === 'closed' || to === 'open' ? 'issues.close' : 'issues.transition';
  if (!hasPerm(req.user, perm)) {
    return problem(res, 403, 'Forbidden', `Permission '${perm}' is required.`);
  }
  next();
}, ah(async (req, res) => {
  const pid = req.project.project_id;
  const id = intParam(req, res, 'id', 'Issue');
  if (id == null) return;
  const to = req.body.to;
  const actor = req.user;
  const at = nowIso();
  let issue;
  try {
    issue = await withTransaction(async (client) => {
      // Locked and re-read inside the transaction so `from` in the ledger is
      // the state we actually departed, even under concurrent transitions.
      const { rows } = await client.query(
        'SELECT * FROM issue WHERE issue_id = $1 AND project_id = $2 FOR UPDATE',
        [id, pid]
      );
      const cur = rows[0];
      if (!cur) throw new HttpError(404, `Issue ${id} not found.`);
      if (!ISSUE_TRANSITIONS[cur.state] || !ISSUE_TRANSITIONS[cur.state].includes(to)) {
        throw new HttpError(409, `Issue #${cur.issue_number} cannot go ${cur.state} → ${to}.`);
      }
      await client.query(
        "UPDATE issue SET state = $1, closed_at = CASE WHEN $1 = 'closed' THEN $2 ELSE closed_at END WHERE issue_id = $3",
        [to, at, cur.issue_id]
      );
      if (to === 'ready_for_retest') {
        await client.query("UPDATE mapping SET state = 'proposed' WHERE mapping_id = $1", [cur.mapping_id]);
      }
      await appendLedger(client, pid, 'issue_transition',
        { issue_id: cur.issue_id, issue_number: cur.issue_number, from: cur.state, to, actor: actor.full_name },
        `Issue #${cur.issue_number} ${cur.state} → ${to} by ${actor.full_name}`);
      return cur;
    });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    throw err;
  }
  res.json({ ok: true, issue_id: issue.issue_id, state: to });
}));

// ---------------------------------------------------------------- ledger
router.get('/ledger', requirePerm('dashboards.view'), ah(async (req, res) => {
  const pid = req.project.project_id;
  const pg = pagination(req);
  const clauses = ['project_id = $1'];
  const params = [pid];
  if (pg) {
    if (pg.cursor) { clauses.push(`ledger_seq > $${params.length + 1}`); params.push(pg.cursor); }
    params.push(pg.limit + 1);
  } else {
    params.push(HARD_CAP);
  }
  const { rows } = await query(
    `SELECT ledger_seq, event_kind, payload_json, chain_sha256, created_at FROM ledger_event
     WHERE ${clauses.join(' AND ')} ORDER BY ledger_seq ASC LIMIT $${params.length}`,
    params
  );
  const items = rows.map((r) => {
    let summary = '';
    try { summary = JSON.parse(r.payload_json).summary || ''; } catch { /* ignore */ }
    return { ledger_seq: Number(r.ledger_seq), event_kind: r.event_kind, summary, chain_sha256: r.chain_sha256, created_at: iso(r.created_at) };
  });
  if (!pg) return res.json(items);
  const hasMore = items.length > pg.limit;
  res.json(paged(hasMore ? items.slice(0, pg.limit) : items, pg, (i) => i.ledger_seq, hasMore));
}));

// Re-walking the chain hashes every payload, so it is throttled: it is
// available to the weakest role and would otherwise be an authorized way to
// occupy the event loop on demand.
const verifyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  message: 'Chain verification is rate limited. Try again shortly.',
});

router.get('/ledger/verify', requirePerm('dashboards.view'), verifyLimiter, ah(async (req, res) => {
  const r = await verifyChain(req.project.project_id);
  // failed_at_seq points the operator at the first bad row (a chain-verify
  // failure is a page-immediately event per spec H3).
  res.json({
    valid: r.valid,
    entries: r.entries,
    head: r.head,
    ...(r.valid ? {} : { reason: r.reason, failed_at_seq: r.failed_at_seq }),
  });
}));

module.exports = router;
