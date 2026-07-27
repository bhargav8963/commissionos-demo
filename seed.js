'use strict';
/**
 * CommissionOS seed script.
 * Runs automatically from server.js when the DB is empty.
 * `npm run seed` (node seed.js --force) wipes and reseeds.
 */
const { db, initSchema } = require('./db');
const { appendLedger } = require('./ledger');

// Deterministic PRNG so reseeds produce the same dataset.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(1337);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const randInt = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const jitter = (v, pct) => v * (1 + (rnd() - 0.5) * pct);

const NOW = Date.now();
const DAY = 24 * 3600 * 1000;
const iso = (t) => new Date(t).toISOString();

function isEmpty() {
  initSchema();
  return db.prepare('SELECT COUNT(*) AS c FROM project').get().c === 0;
}

function reset() {
  initSchema();
  const tables = [
    'ledger_event', 'issue', 'verification_event', 'work_item', 'work_package',
    'mapping', 'live_point', 'live_device', 'gateway', 'design_point',
    'equipment', 'app_user', 'project',
  ];
  const wipe = db.transaction(() => {
    for (const t of tables) db.prepare(`DELETE FROM ${t}`).run();
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'ledger_event'").run();
  });
  wipe();
}

function seed() {
  initSchema();

  // ---------- project + users ----------
  const projectId = db
    .prepare('INSERT INTO project (name, site, org_name) VALUES (?, ?, ?)')
    .run('Ashburn DC-4 · Data Hall 2', 'ASH-DC4 · Bldg 2 · DH2', 'Vector Cx Group').lastInsertRowid;

  const insUser = db.prepare('INSERT INTO app_user (full_name, role, org) VALUES (?, ?, ?)');
  const users = {
    priya: insUser.run('Priya Nair', 'cx_manager', 'Vector Cx Group').lastInsertRowid,
    marcus: insUser.run('Marcus Torres', 'technician', 'Vector Cx Group').lastInsertRowid,
    dana: insUser.run('Dana Whitfield', 'integrator', 'Integrity Controls').lastInsertRowid,
    sam: insUser.run('Sam Okafor', 'owner_viewer', 'Meridian (Owner)').lastInsertRowid,
  };

  // ---------- gateway + devices ----------
  const gatewayId = db
    .prepare('INSERT INTO gateway (project_id, label, status, last_heartbeat, ot_segment, sw_version, ntp_status, queue_depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(projectId, 'GW-ASH-01', 'online', iso(NOW), 'BACnet/IP · vlan 210', '1.4.2 (signed)', 'synced ±4 ms', 0).lastInsertRowid;

  const insDevice = db.prepare(
    'INSERT INTO live_device (gateway_id, device_instance, vendor, model, firmware) VALUES (?, ?, ?, ?, ?)'
  );
  const devices = {
    fx80: insDevice.run(gatewayId, 1001, 'Johnson Controls', 'FX-80', '3.8.2').lastInsertRowid,
    pxc4: insDevice.run(gatewayId, 1002, 'Siemens', 'PXC4', '4.1.0').lastInsertRowid,
    pm8k: insDevice.run(gatewayId, 2001, 'Schneider Electric', 'PM8000', '2.4.1').lastInsertRowid,
  };

  // ---------- equipment ----------
  const LOC = 'ASH-DC4 · Bldg 2 · DH2';
  const insEquip = db.prepare(
    'INSERT INTO equipment (project_id, tag, equipment_type, system, location_path) VALUES (?, ?, ?, ?, ?)'
  );
  const equip = {};
  for (const tag of ['CH-01', 'CH-02']) equip[tag] = insEquip.run(projectId, tag, 'chiller', 'mechanical', LOC).lastInsertRowid;
  for (const tag of ['CRAH-2-01', 'CRAH-2-02', 'CRAH-2-03', 'CRAH-2-04']) equip[tag] = insEquip.run(projectId, tag, 'crah', 'mechanical', LOC).lastInsertRowid;
  for (const tag of ['GEN-01', 'GEN-02']) equip[tag] = insEquip.run(projectId, tag, 'generator', 'electrical', LOC).lastInsertRowid;
  equip['UPS-01'] = insEquip.run(projectId, 'UPS-01', 'ups', 'electrical', LOC).lastInsertRowid;
  equip['PDU-2-01'] = insEquip.run(projectId, 'PDU-2-01', 'pdu', 'electrical', LOC).lastInsertRowid;

  // ---------- design points ----------
  // [suffix, description, expected_type, expected_units, liveSuffix]
  const POINT_DEFS = {
    chiller: [
      ['CHWST', 'Chilled Water Supply Temp', 'AI', '°F', 'CHW.ST'],
      ['CHWRT', 'Chilled Water Return Temp', 'AI', '°F', 'CHW.RT'],
      ['EVAP_DP', 'Evaporator Differential Pressure', 'AI', 'PSI', 'EVAP.DP'],
      ['COND_DP', 'Condenser Differential Pressure', 'AI', 'PSI', 'COND.DP'],
      ['RLA', 'Percent Rated Load Amps', 'AI', '%', 'RLA'],
      ['KW', 'Chiller Power', 'AI', 'kW', 'KW'],
      ['SS', 'Chiller Run Status', 'BI', '', 'STATUS'],
      ['FAULT', 'Chiller Fault Alarm', 'BI', '', 'ALM'],
      ['CHWF_SP', 'Chilled Water Flow Setpoint', 'AV', 'GPM', 'CHWF.SP'],
    ],
    crah: [
      ['SAT', 'Supply Air Temp', 'AI', '°F', 'SAT'],
      ['RAT', 'Return Air Temp', 'AI', '°F', 'RAT'],
      ['RH', 'Return Air Relative Humidity', 'AI', '%RH', 'RH'],
      ['FAN_SS', 'Fan Start/Stop Status', 'BI', '', 'FANSS'],
      ['VFD_SPD', 'Fan VFD Speed Feedback', 'AI', 'Hz', 'VFDSPD'],
      ['CW_VLV', 'Chilled Water Valve Command', 'AO', '%', 'CWVLV'],
      ['PWR', 'Fan Power', 'AI', 'kW', 'PWR'],
    ],
    generator: [
      ['KW', 'Generator Total Power', 'AI', 'kW', 'KW_TOT'],
      ['GEN_SS', 'Generator Run Status', 'BI', '', 'SS'],
      ['FUEL_LVL', 'Fuel Tank Level', 'AI', '%', 'FUEL'],
      ['BLOCK_TEMP', 'Engine Block Temp', 'AI', '°F', 'BLK_TEMP'],
    ],
    ups: [
      ['BYPASS_SS', 'Static Bypass Status', 'BI', '', 'BYP_SS'],
      ['BATT_V', 'Battery String Voltage', 'AI', 'V', 'BATT_V'],
      ['LOAD_PCT', 'UPS Load Percent', 'AI', '%', 'LOAD'],
      ['INPUT_V', 'Input Voltage L-L', 'AI', 'V', 'IN_V'],
    ],
    pdu: [
      ['AMPS', 'PDU Output Current', 'AI', 'A', 'AMPS'],
      ['KW', 'PDU Real Power', 'AI', 'kW', 'KW'],
      ['VOLT_V', 'PDU Output Voltage L-L', 'AI', 'V', 'V'],
    ],
  };
  // Which device hosts which equipment's live points.
  const EQUIP_DEVICE = {
    'CH-01': 'fx80', 'CH-02': 'fx80',
    'CRAH-2-01': 'fx80', 'CRAH-2-02': 'fx80',
    'CRAH-2-03': 'pxc4', 'CRAH-2-04': 'pxc4',
    'UPS-01': 'pxc4',
    'GEN-01': 'pm8k', 'GEN-02': 'pm8k',
    'PDU-2-01': 'pm8k',
  };
  const livePrefix = (tag) => {
    if (tag.startsWith('CH-')) return 'CH' + tag.slice(3) + '.';
    if (tag.startsWith('CRAH-2-')) return 'CRAH2_' + tag.slice(7) + '.';
    if (tag.startsWith('GEN-')) return 'G' + Number(tag.slice(4)) + '.';
    if (tag.startsWith('UPS-')) return 'UPS' + Number(tag.slice(4)) + '.';
    if (tag.startsWith('PDU-2-')) return 'PDU2_' + tag.slice(6) + '.';
    return tag + '.';
  };

  const insDP = db.prepare(
    'INSERT INTO design_point (project_id, equipment_id, name, description, expected_type, expected_units) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const designPoints = []; // {design_point_id, tag, equipment_type, suffix, description, expected_type, expected_units, liveSuffix}
  for (const [tag, equipId] of Object.entries(equip)) {
    const type = tag.startsWith('CH-') ? 'chiller'
      : tag.startsWith('CRAH') ? 'crah'
      : tag.startsWith('GEN') ? 'generator'
      : tag.startsWith('UPS') ? 'ups' : 'pdu';
    for (const [suffix, desc, etype, units, liveSuffix] of POINT_DEFS[type]) {
      const id = insDP.run(projectId, equipId, `${tag}_${suffix}`, desc, etype, units).lastInsertRowid;
      designPoints.push({ design_point_id: id, tag, equipment_type: type, suffix, description: desc, expected_type: etype, expected_units: units, liveSuffix });
    }
  }

  // ---------- mapping state plan ----------
  // 61 points: 25 verified, 10 proposed, 15 suggested, 3 failed, 8 unmapped.
  const plan = [
    ...Array(25).fill('verified'),
    ...Array(10).fill('proposed'),
    ...Array(15).fill('suggested'),
    ...Array(3).fill('failed'),
    ...Array(8).fill('unmapped'),
  ];
  // Shuffle deterministically.
  for (let i = plan.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [plan[i], plan[j]] = [plan[j], plan[i]];
  }

  // ---------- live points ----------
  const insLP = db.prepare(
    `INSERT INTO live_point
      (live_device_id, object_type, object_instance, raw_name, raw_description, normalized_units, status, last_value_json, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
  );
  const objCounters = { fx80: { AI: 40, BI: 20, AO: 10, AV: 30 }, pxc4: { AI: 40, BI: 20, AO: 10, AV: 30 }, pm8k: { AI: 10, BI: 10, AO: 0, AV: 0 } };
  const nextObjInst = (devKey, otype) => ++objCounters[devKey][otype];

  const baseValueFor = (units, etype) => {
    if (etype === 'BI') return rnd() < 0.8 ? 1 : 0;
    switch (units) {
      case '°F': return randInt(44, 72);
      case '%RH': return randInt(30, 60);
      case 'kW': return randInt(50, 900);
      case 'PSI': return randInt(40, 90);
      case '%': return randInt(20, 95);
      case 'Hz': return randInt(38, 60);
      case 'V': return randInt(205, 280);
      case 'A': return randInt(40, 320);
      case 'GPM': return randInt(400, 1200);
      default: return randInt(0, 100);
    }
  };
  const initialValueJson = (units, etype, at) =>
    JSON.stringify({ value: baseValueFor(units, etype), quality: 'good', at: iso(at) });

  const insMapping = db.prepare(
    `INSERT INTO mapping
      (project_id, design_point_id, live_point_id, state, confidence, score_breakdown_json, suggested_by, approved_by, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const scoreFor = (confidence) => ({
    token_sim: +Math.min(0.99, jitter(confidence, 0.25)).toFixed(2),
    unit_match: rnd() < 0.85 ? 1.0 : 0.0,
    type_match: rnd() < 0.9 ? 1.0 : 0.0,
    device_locality: +Math.min(0.99, jitter(confidence, 0.35)).toFixed(2),
  });

  // Build live points for all mapped states and insert mappings.
  const mappings = []; // {mapping_id, state, dp, live_point_id, confidence}
  let suggestedSeq = 0;
  designPoints.forEach((dp, i) => {
    const state = plan[i];
    let livePointId = null;
    if (state !== 'unmapped') {
      const devKey = EQUIP_DEVICE[dp.tag];
      const otype = dp.expected_type === 'BI' ? 'BI' : dp.expected_type === 'AO' ? 'AO' : dp.expected_type === 'AV' ? 'AV' : 'AI';
      livePointId = insLP.run(
        devices[devKey], otype, nextObjInst(devKey, otype),
        livePrefix(dp.tag) + dp.liveSuffix,
        dp.description,
        dp.expected_units,
        initialValueJson(dp.expected_units, dp.expected_type, NOW - randInt(1, 60) * 60000),
        iso(NOW - randInt(1, 30) * 60000)
      ).lastInsertRowid;
    }
    let confidence = null, scoreJson = null, suggestedBy = null, approvedBy = null, approvedAt = null;
    if (state === 'suggested') {
      // 6 high (>=0.9), 6 med (0.5-0.85), 3 low (<0.5, with candidates)
      const seq = suggestedSeq++;
      const tier = seq < 6 ? 'high' : seq < 12 ? 'med' : 'low';
      confidence = tier === 'high' ? +(0.9 + rnd() * 0.09).toFixed(2)
        : tier === 'med' ? +(0.52 + rnd() * 0.3).toFixed(2)
        : +(0.28 + rnd() * 0.2).toFixed(2);
      suggestedBy = 'engine:v1.2';
      scoreJson = JSON.stringify(scoreFor(confidence));
    } else if (state !== 'unmapped') {
      confidence = +(0.72 + rnd() * 0.27).toFixed(2);
      suggestedBy = 'engine:v1.2';
      scoreJson = JSON.stringify(scoreFor(confidence));
      approvedBy = users.priya;
      approvedAt = iso(NOW - randInt(15, 16) * DAY + randInt(0, 8) * 3600 * 1000);
    }
    const mappingId = insMapping.run(
      projectId, dp.design_point_id, livePointId, state,
      confidence, scoreJson, suggestedBy, approvedBy, approvedAt
    ).lastInsertRowid;
    mappings.push({ mapping_id: mappingId, state, dp, live_point_id: livePointId, confidence });
  });

  // ---------- live-point stragglers (discovered but not mapped) ----------
  const stragglers = [
    ['fx80', 'AI', 'CH03.CHW.ST', 'Chiller 3 CHW Supply Temp (future)', '°F'],
    ['fx80', 'AI', 'CH03.CHW.RT', 'Chiller 3 CHW Return Temp (future)', '°F'],
    ['fx80', 'BI', 'BLDG2.DH2.SMOKE', 'Smoke Damper DH2', ''],
    ['pxc4', 'AI', 'CRAH2_05.SAT', 'CRAH 5 Supply Air Temp (future)', '°F'],
    ['pxc4', 'AI', 'MISC.TEMP_12', 'Unlabeled Temp Sensor', '°F'],
    ['pxc4', 'AI', 'SPARE.AI_07', 'Spare Analog Input 7', ''],
    ['pm8k', 'AI', 'PDU2_02.KW', 'PDU-2-02 Real Power (future)', 'kW'],
    ['pm8k', 'AI', 'ATS1.SRC1_A', 'ATS-1 Source 1 Amps', 'A'],
    ['pm8k', 'AI', 'ATS1.SRC2_A', 'ATS-1 Source 2 Amps', 'A'],
    ['pm8k', 'AI', 'G1.FREQ', 'Gen 1 Output Frequency', 'Hz'],
    ['pm8k', 'BI', 'TEST.POINT.01', 'Integrator Test Point', ''],
    ['fx80', 'AO', 'ECON.DMPR_01', 'Economizer Damper Cmd', '%'],
  ];
  for (const [devKey, otype, name, desc, units] of stragglers) {
    insLP.run(
      devices[devKey], otype, nextObjInst(devKey, otype),
      name, desc, units,
      initialValueJson(units, otype, NOW - randInt(1, 60) * 60000),
      iso(NOW - randInt(1, 30) * 60000)
    );
  }

  // ---------- candidates for every suggested mapping (top 3 alternates on same device) ----------
  const updCandidates = db.prepare('UPDATE mapping SET score_breakdown_json = ? WHERE mapping_id = ?');
  for (const m of mappings.filter((x) => x.state === 'suggested')) {
    const own = db.prepare('SELECT live_device_id, raw_name FROM live_point WHERE live_point_id = ?').get(m.live_point_id);
    const alts = db.prepare(
      'SELECT live_point_id, raw_name FROM live_point WHERE live_device_id = ? AND live_point_id != ? ORDER BY live_point_id'
    ).all(own.live_device_id, m.live_point_id);
    const candidates = [{ live_point_id: m.live_point_id, raw_name: own.raw_name, confidence: m.confidence }];
    // Two deterministic alternates with slightly lower confidence.
    const altIdx = [m.mapping_id % alts.length, (m.mapping_id + 3) % alts.length];
    for (let k = 0; k < 2; k++) {
      const a = alts[altIdx[k]];
      candidates.push({
        live_point_id: a.live_point_id,
        raw_name: a.raw_name,
        confidence: +Math.max(0.05, m.confidence - 0.05 - k * 0.08 - rnd() * 0.04).toFixed(2),
      });
    }
    candidates.sort((a, b) => b.confidence - a.confidence);
    const sb = JSON.parse(db.prepare('SELECT score_breakdown_json FROM mapping WHERE mapping_id = ?').get(m.mapping_id).score_breakdown_json);
    sb.candidates = candidates.slice(0, 3);
    updCandidates.run(JSON.stringify(sb), m.mapping_id);
  }

  // ---------- verification events + issues ----------
  const insEvent = db.prepare(
    `INSERT INTO verification_event
      (project_id, mapping_id, event_type, actor_id, occurred_at, recorded_value_json, reference_value_json, failure_reason, note, offline_captured, client_event_uuid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insIssue = db.prepare(
    `INSERT INTO issue (project_id, mapping_id, opened_from_event, state, assignee_id, opened_at, closed_at, issue_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  let uuidCounter = 1;
  const seedUuid = () => `seed-uuid-${String(uuidCounter++).padStart(4, '0')}`;

  const verified = mappings.filter((m) => m.state === 'verified');
  // Spread 25 verify_pass events over the past 14 days (2-6 per active day).
  const verTimes = verified.map(() => NOW - rnd() * 14 * DAY).sort((a, b) => a - b);
  const verEvents = [];
  verified.forEach((m, i) => {
    const at = verTimes[i];
    const units = m.dp.expected_units;
    const val = units === '' ? 1 : +jitter(baseValueFor(units, m.dp.expected_type), 0.05).toFixed(1);
    const ref = units === '' ? 1 : +(val + (rnd() - 0.5) * 0.4).toFixed(1);
    const eventId = insEvent.run(
      projectId, m.mapping_id, 'verify_pass', users.marcus, iso(at),
      JSON.stringify({ value: val, units, quality: 'good' }),
      JSON.stringify({ value: ref, units, source: 'calibrated handheld' }),
      null, 'Point-to-point OK', rnd() < 0.2 ? 1 : 0, seedUuid()
    ).lastInsertRowid;
    verEvents.push({ eventId, mapping: m, at });
  });

  const FAIL_REASONS = ['Wrong point responds', 'No response', 'Wrong scaling/units'];
  const failed = mappings.filter((m) => m.state === 'failed');
  // Plan failures first so issue numbers follow chronological order (oldest = 336).
  const failPlan = failed.map((m, i) => {
    const at = NOW - randInt(1, 4) * DAY + randInt(0, 8) * 3600 * 1000;
    const isGen = m.dp.equipment_type === 'generator';
    const reason = isGen ? 'Wrong scaling/units' : FAIL_REASONS[i % 2]; // non-GEN: wrong point / no response
    const units = m.dp.expected_units;
    // Plausible reference from an applied/calibrated source.
    const ref = units === '' ? 1 : units === '°F' ? 45.0 : +jitter(baseValueFor(units, m.dp.expected_type), 0.06).toFixed(1);
    let bms, quality;
    if (reason === 'No response') { bms = null; quality = 'stale'; }
    else if (reason === 'Wrong scaling/units') { bms = +(ref * 10).toFixed(1); quality = 'good'; } // ×10 scale factor hint
    else { bms = units === '' ? 0 : +(ref + 13.2).toFixed(1); quality = 'good'; } // wrong point responds
    return { mapping: m, at, reason, units, ref, bms, quality, state: i === 0 ? 'acknowledged' : 'open' };
  });
  const ISSUE_NUMS = [336, 338, 341];
  [...failPlan].sort((a, b) => a.at - b.at).forEach((f, idx) => { f.issueNumber = ISSUE_NUMS[idx]; });

  const failInfo = [];
  for (const f of failPlan) {
    const m = f.mapping;
    const eventId = insEvent.run(
      projectId, m.mapping_id, 'verify_fail', users.marcus, iso(f.at),
      JSON.stringify({ value: f.bms, units: f.units, quality: f.quality }),
      JSON.stringify({ value: f.ref, units: f.units, source: 'applied source (calibrated)' }),
      f.reason, `Mismatch during P2P: ${f.reason.toLowerCase()}`, 0, seedUuid()
    ).lastInsertRowid;
    const issueId = insIssue.run(
      projectId, m.mapping_id, eventId, f.state, users.dana, iso(f.at), null, f.issueNumber
    ).lastInsertRowid;
    failInfo.push({ eventId, issueId, issueNumber: f.issueNumber, mapping: m, at: f.at, reason: f.reason });
  }

  // ---------- work package ----------
  const pkgId = db
    .prepare('INSERT INTO work_package (project_id, name, assignee_id, status, due_date, scope_line) VALUES (?, ?, ?, ?, ?, ?)')
    .run(projectId, 'DH2 · Mechanical P2P — Week 3', users.marcus, 'in_progress', '2026-07-28', 'DH2 · Row C · 8 units').lastInsertRowid;
  const insItem = db.prepare('INSERT INTO work_item (package_id, mapping_id, sequence) VALUES (?, ?, ?)');
  const pkgMappings = [
    ...mappings.filter((m) => m.state === 'proposed'),
    ...mappings.filter((m) => m.state === 'failed'),
    ...verified.slice(0, 5),
  ];
  pkgMappings.forEach((m, i) => insItem.run(pkgId, m.mapping_id, i + 1));

  // ---------- ledger history (chronological) ----------
  const t0 = NOW - 17 * DAY;
  appendLedger(projectId, 'seed', { project: 'Ashburn DC-4 · Data Hall 2', org: 'Vector Cx Group' }, 'Project seeded', iso(t0));
  appendLedger(projectId, 'gateway_online', { gateway: 'GW-ASH-01' }, 'Gateway GW-ASH-01 came online', iso(t0 + 3600e3));
  appendLedger(projectId, 'points_discovered', { gateway: 'GW-ASH-01', count: mappings.filter((m) => m.live_point_id).length + stragglers.length }, `Discovered ${mappings.filter((m) => m.live_point_id).length + stragglers.length} live points`, iso(t0 + 2 * 3600e3));

  const tSug = NOW - 16 * DAY;
  for (const m of mappings.filter((x) => x.state !== 'unmapped')) {
    appendLedger(projectId, 'mapping_suggested',
      { mapping_id: m.mapping_id, design_point: m.dp.tag + '_' + m.dp.suffix, confidence: m.confidence },
      `Engine suggested ${m.dp.tag}_${m.dp.suffix} (conf ${m.confidence})`, iso(tSug + rnd() * 6 * 3600e3));
  }
  const approved = mappings.filter((m) => ['proposed', 'verified', 'failed'].includes(m.state));
  // Verification time per mapping (pass or fail), so approvals can precede them by 0-3 days.
  const verTimeByMapping = new Map();
  for (const e of verEvents) verTimeByMapping.set(e.mapping.mapping_id, e.at);
  for (const f of failInfo) verTimeByMapping.set(f.mapping.mapping_id, f.at);

  // Approval scheduling: work backwards from a smooth target proposed line.
  // proposed(day) = cumApprovals(day) - cumVerifications(day). Pick a smooth S(day)
  // rising ~2 → 10, then each day's approval capacity = verifications(day) + ΔS(day).
  // Verified/failed approvals are placed earliest-deadline-first inside their 0-3 day
  // pre-verification window; still-proposed approvals absorb the remaining capacity.
  const dayKey = (t) => iso(t).slice(0, 10);
  const dayMs = (d) => Date.parse(d + 'T00:00:00Z');
  const firstVerDay = dayKey(Math.min(...verTimeByMapping.values()));
  const allDays = [];
  for (let t = dayMs(firstVerDay) - 2 * DAY; t <= NOW; t += DAY) allDays.push(dayKey(t));
  const nDays = allDays.length;
  const verPerDay = {};
  for (const t of verTimeByMapping.values()) verPerDay[dayKey(t)] = (verPerDay[dayKey(t)] || 0) + 1;

  const verifiedApproved = approved.filter((m) => verTimeByMapping.has(m.mapping_id));
  const pending = approved.filter((m) => !verTimeByMapping.has(m.mapping_id));
  const deadlineDay = (m) => dayKey(verTimeByMapping.get(m.mapping_id));
  const eligibleDay = (m) => dayKey(Math.max(verTimeByMapping.get(m.mapping_id) - 3 * DAY, dayMs(allDays[0])));
  const byEligible = new Map(); // day -> [mapping]
  for (const m of verifiedApproved) {
    const d = eligibleDay(m);
    if (!byEligible.has(d)) byEligible.set(d, []);
    byEligible.get(d).push(m);
  }

  const apprTimeByMapping = new Map();
  const pool = []; // verified mappings whose approval window has opened
  let pendingIdx = 0, prevS = 0;
  for (const d of allDays) {
    const i = allDays.indexOf(d);
    for (const m of byEligible.get(d) || []) pool.push(m);
    pool.sort((a, b) => deadlineDay(a).localeCompare(deadlineDay(b)) || a.mapping_id - b.mapping_id);
    const S = Math.max(1, Math.round(1 + 9 * ((i + 1) / nDays)));
    let capacity = (verPerDay[d] || 0) + (S - prevS);
    prevS = S;
    const t0d = dayMs(d);
    while (capacity > 0 && pool.length) {
      const m = pool.shift();
      const verAt = verTimeByMapping.get(m.mapping_id);
      const lo = Math.max(t0d, verAt - 3 * DAY);
      const hi = Math.min(t0d + DAY - 1, verAt - 60e3);
      apprTimeByMapping.set(m.mapping_id, lo + rnd() * Math.max(1, hi - lo));
      capacity--;
    }
    while (capacity > 0 && pendingIdx < pending.length) {
      apprTimeByMapping.set(pending[pendingIdx++].mapping_id, t0d + rnd() * DAY);
      capacity--;
    }
  }
  // Any leftovers (edge cases): place near now, still before verification if applicable.
  for (const m of verifiedApproved) {
    if (!apprTimeByMapping.has(m.mapping_id)) {
      apprTimeByMapping.set(m.mapping_id, Math.max(verTimeByMapping.get(m.mapping_id) - 3600e3, tSug + 6 * 3600e3));
    }
  }
  for (const m of pending) {
    if (!apprTimeByMapping.has(m.mapping_id)) apprTimeByMapping.set(m.mapping_id, NOW - rnd() * DAY);
  }

  for (const m of approved) {
    appendLedger(projectId, 'mapping_approved',
      { mapping_id: m.mapping_id, design_point: m.dp.tag + '_' + m.dp.suffix, approved_by: 'Priya Nair' },
      `Priya Nair approved ${m.dp.tag}_${m.dp.suffix} → proposed`, iso(apprTimeByMapping.get(m.mapping_id)));
  }
  appendLedger(projectId, 'package_created',
    { package_id: pkgId, name: 'DH2 · Mechanical P2P — Week 3', assignee: 'Marcus Torres', items: pkgMappings.length },
    `Work package created: DH2 · Mechanical P2P — Week 3 (${pkgMappings.length} items)`, iso(NOW - 14.5 * DAY));

  // Merge verification + issue events chronologically.
  const timeline = [
    ...verEvents.map((e) => ({ at: e.at, kind: 'pass', e })),
    ...failInfo.map((f) => ({ at: f.at, kind: 'fail', f })),
  ].sort((a, b) => a.at - b.at);
  for (const item of timeline) {
    if (item.kind === 'pass') {
      const m = item.e.mapping;
      appendLedger(projectId, 'verification',
        { mapping_id: m.mapping_id, event_id: item.e.eventId, result: 'pass', actor: 'Marcus Torres' },
        `Marcus Torres verified ${m.dp.tag}_${m.dp.suffix}`, iso(item.at));
    } else {
      const f = item.f;
      appendLedger(projectId, 'verification',
        { mapping_id: f.mapping.mapping_id, event_id: f.eventId, result: 'fail', actor: 'Marcus Torres', failure_reason: f.reason },
        `Marcus Torres failed ${f.mapping.dp.tag}_${f.mapping.dp.suffix}: ${f.reason}`, iso(f.at));
      appendLedger(projectId, 'issue_opened',
        { issue_id: f.issueId, issue_number: f.issueNumber, mapping_id: f.mapping.mapping_id, assignee: 'Dana Whitfield' },
        `Issue #${f.issueNumber} opened for ${f.mapping.dp.tag}_${f.mapping.dp.suffix} → Dana Whitfield`, iso(f.at + 60e3));
    }
  }
  const acked = failInfo[0];
  if (acked) {
    appendLedger(projectId, 'issue_transition',
      { issue_id: acked.issueId, issue_number: acked.issueNumber, from: 'open', to: 'acknowledged', actor: 'Dana Whitfield' },
      `Issue #${acked.issueNumber} acknowledged by Dana Whitfield`, iso(acked.at + 2 * 3600e3));
  }

  return { projectId, counts: db.prepare('SELECT state, COUNT(*) c FROM mapping GROUP BY state').all() };
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  if (!force && !isEmpty()) {
    console.log('DB already seeded. Use `npm run seed` (node seed.js --force) to reseed.');
    process.exit(0);
  }
  if (force) reset();
  const { counts } = seed();
  console.log('Seeded. Mapping state counts:', counts.map((r) => `${r.state}=${r.c}`).join(', '));
}

module.exports = { seedIfEmpty: () => { if (isEmpty()) { const r = seed(); console.log('Database seeded:', r.counts.map((c) => `${c.state}=${c.c}`).join(', ')); } } };
