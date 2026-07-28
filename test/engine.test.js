'use strict';
/**
 * Matching engine tests (spec H1): table-driven unit tests for the pure
 * functions, plus API integration for POST /mappings/suggest and match_label
 * capture against the test database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

const { normalize, anchorEquipment, normalizeUnit, ABBREVIATIONS } = require('../engine/normalize');
const { jaccard, jaroWinkler } = require('../engine/similarity');
const { score, unitCompat, typeCompat } = require('../engine/score');
const { assign } = require('../engine/assign');

// ---------------------------------------------------------------- normalize
const NORMALIZE_CASES = [
  // [input, expected tokens]
  ['CH-01_CHWST', ['CH', '1', 'CHILLED', 'WATER', 'SUPPLY', 'TEMPERATURE']],
  ['CH01.CHW.ST', ['CH', '1', 'CHILLED', 'WATER', 'SUPPLY', 'TEMPERATURE']],
  ['ch_1_chwst', ['CH', '1', 'CHILLED', 'WATER', 'SUPPLY', 'TEMPERATURE']], // case-insensitive
  ['CRAH2_01.VFDSPD', ['CRAH', '2', '1', 'VARIABLE', 'FREQUENCY', 'DRIVE', 'SPEED']],
  ['G1.KW_TOT', ['G', '1', 'KILOWATT', 'TOTAL']],
  ['UPS1.BYP_SS', ['UPS', '1', 'BYPASS', 'STATUS']],
  ['CH01.CHWF.SP', ['CH', '1', 'CHILLED', 'WATER', 'FLOW', 'SETPOINT']],
  ['Chilled Water Supply Temp', ['CHILLED', 'WATER', 'SUPPLY', 'TEMPERATURE']],
  ['CRAH2_03.RH', ['CRAH', '2', '3', 'RELATIVE', 'HUMIDITY']],
];

test('normalize: delimiters, case, number canonicalization, abbreviation expansion', () => {
  for (const [input, expected] of NORMALIZE_CASES) {
    assert.deepEqual(normalize(input), expected, input);
  }
});

test('normalize: composed abbreviations decompose (CHWST, FANSS, CWVLV)', () => {
  assert.deepEqual(normalize('CHWST'), ['CHILLED', 'WATER', 'SUPPLY', 'TEMPERATURE']);
  assert.deepEqual(normalize('FANSS'), ['FAN', 'STATUS']);
  assert.deepEqual(normalize('CWVLV'), ['CHILLED', 'WATER', 'VALVE']);
  // ...but partial matches must NOT expand (STATUS is not ST + ATUS)
  assert.deepEqual(normalize('STATUS'), ['STATUS']);
  assert.deepEqual(normalize('BYPASS'), ['BYPASS']);
});

test('normalize: org override dictionary wins over base', () => {
  const dict = { ...ABBREVIATIONS.map, CHW: 'CUSTOM WATER' };
  assert.deepEqual(normalize('CHW.ST', dict), ['CUSTOM', 'WATER', 'SUPPLY', 'TEMPERATURE']);
});

// ----------------------------------------------------------- anchorEquipment
const ANCHOR_CASES = [
  ['CH01', 'CH-01'],
  ['CH_1', 'CH-01'],
  ['CH-1', 'CH-01'],
  ['Ch-1', 'CH-01'],
  ['CH01.CHW.ST', 'CH-01'],
  ['CH-01_CHWST', 'CH-01'],
  ['CRAH2_01', 'CRAH-2-01'],
  ['CRAH-2-01', 'CRAH-2-01'],
  ['CRAH2_03.SAT', 'CRAH-2-03'],
  ['PDU2_02.KW', 'PDU-2-02'],
  ['G1.FREQ', 'G-01'],
  ['MISC.TEMP_12', null],
  ['SPARE.AI_07', null],
  ['TEST.POINT.01', null],
  ['ECON.DMPR_01', null],
  ['01CH', null],
  ['', null],
];

test('anchorEquipment: tag canonicalization table', () => {
  for (const [input, expected] of ANCHOR_CASES) {
    assert.equal(anchorEquipment(input), expected, input);
  }
});

// ---------------------------------------------------------------- similarity
test('jaccard: known values', () => {
  assert.equal(jaccard(new Set(['A', 'B', 'C']), new Set(['B', 'C', 'D'])), 0.5);
  assert.equal(jaccard(new Set(['A']), new Set(['A'])), 1);
  assert.equal(jaccard(new Set(['A']), new Set(['B'])), 0);
  assert.equal(jaccard(new Set(), new Set()), 1);
  assert.equal(jaccard(new Set(), new Set(['A'])), 0);
});

test('jaroWinkler: known values', () => {
  assert.equal(jaroWinkler('MARTHA', 'MARTHA'), 1);
  assert.ok(Math.abs(jaroWinkler('MARTHA', 'MARHTA') - 0.9611) < 0.001);
  assert.ok(Math.abs(jaroWinkler('DIXON', 'DICKSONX') - 0.8133) < 0.001);
  assert.ok(Math.abs(jaroWinkler('DWAYNE', 'DUANE') - 0.84) < 0.001);
  assert.equal(jaroWinkler('', 'ABC'), 0);
});

// --------------------------------------------------------------------- units
test('normalizeUnit: canonical groups and unknown', () => {
  assert.equal(normalizeUnit('°F'), 'temperature');
  assert.equal(normalizeUnit('kW'), 'power');
  assert.equal(normalizeUnit('%RH'), 'humidity');
  assert.equal(normalizeUnit('%'), 'percent');
  assert.equal(normalizeUnit('A'), 'current');
  assert.equal(normalizeUnit('GPM'), 'flow');
  assert.equal(normalizeUnit('Hz'), 'frequency');
  assert.equal(normalizeUnit('FURLONGS'), null);
});

test('unitCompat: same group=1, contradiction=0, unknown/empty=0.5', () => {
  assert.equal(unitCompat('°F', 'F'), 1);
  assert.equal(unitCompat('kW', 'KW'), 1);
  assert.equal(unitCompat('°F', 'PSI'), 0); // both known, different groups
  assert.equal(unitCompat('°F', 'FURLONGS'), 0.5); // unknown side
  assert.equal(unitCompat('°F', ''), 0.5); // empty side
  assert.equal(unitCompat('', ''), 0.5);
});

test('typeCompat: exact=1, analog-vs-binary=0, same-family cross=0.5', () => {
  assert.equal(typeCompat('AI', 'AI'), 1);
  assert.equal(typeCompat('AI', 'BI'), 0);
  assert.equal(typeCompat('BI', 'AV'), 0);
  assert.equal(typeCompat('AO', 'AV'), 0.5);
  assert.equal(typeCompat('AI', 'AO'), 0.5);
});

// --------------------------------------------------------------------- score
const DP = { name: 'CH-01_CHWST', description: 'Chilled Water Supply Temp', expected_type: 'AI', expected_units: '°F' };
const LP = { raw_name: 'CH01.CHW.ST', raw_description: 'Chilled Water Supply Temp', object_type: 'AI', normalized_units: '°F' };

test('score: identical pair scores ~1 with locality 1', () => {
  const r = score(DP, LP, { locality: 1 });
  assert.ok(r.score > 0.99, `score ${r.score}`);
  assert.equal(r.breakdown.capped, false);
});

test('score: unit contradiction hard-caps at 0.3', () => {
  const r = score(DP, { ...LP, normalized_units: 'PSI' }, { locality: 1 });
  assert.ok(r.score <= 0.3, `score ${r.score}`);
  assert.equal(r.breakdown.unit_match, 0);
  assert.equal(r.breakdown.capped, true);
});

test('score: type contradiction hard-caps at 0.4', () => {
  const r = score(DP, { ...LP, object_type: 'BI', normalized_units: '' }, { locality: 1 });
  assert.ok(r.score <= 0.4, `score ${r.score}`);
  assert.equal(r.breakdown.type_match, 0);
  assert.equal(r.breakdown.capped, true);
});

test('score: breakdown carries all explainable factors', () => {
  const r = score(DP, LP, { locality: 0.5 });
  for (const k of ['token_sim', 'jaro_winkler', 'unit_match', 'type_match', 'device_locality', 'capped']) {
    assert.ok(k in r.breakdown, k);
  }
  assert.equal(r.breakdown.device_locality, 0.5);
});

// -------------------------------------------------------------------- assign
test('assign: greedy one-to-one, higher score wins, loser gets next best', () => {
  const pairs = [
    { design_point_id: 1, live_point_id: 10, score: 0.9 },
    { design_point_id: 2, live_point_id: 10, score: 0.8 },
    { design_point_id: 2, live_point_id: 11, score: 0.7 },
    { design_point_id: 1, live_point_id: 11, score: 0.6 },
  ];
  const out = assign(pairs);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { design_point_id: 1, live_point_id: 10, score: 0.9 });
  assert.deepEqual(out[1], { design_point_id: 2, live_point_id: 11, score: 0.7 });
});

// ------------------------------------------------------- integration (DB/API)
let pid, mgr, tech;

test.before(async () => {
  reseed();
  pid = await projectId();
  mgr = await login(USERS.priya);
  tech = await login(USERS.marcus);
});
test.after(() => db.close());

const as = (cookie) => supertest.agent(app).set('Cookie', `cos_session=${cookie}`);

test('POST mappings/suggest: re-scores unmapped+suggested, never touches proposed/verified/failed', async () => {
  const lockedBefore = (await db.query(
    `SELECT m.mapping_id, m.state, m.confidence, m.live_point_id FROM mapping m
     WHERE m.project_id = $1 AND m.state IN ('proposed','verified','failed')`, [pid])).rows;
  const ledgerBefore = (await db.query(
    "SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = 'mappings_suggested'", [pid])).rows[0].c;

  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/suggest`).send({});
  assert.equal(res.status, 200);
  assert.equal(res.body.scored, 23); // 15 suggested + 8 unmapped in the seed
  // 15 get assignments. The rest stay unmapped: a design point is only scored
  // against live points anchored to its own equipment, and a pair below the
  // MIN_SCORE floor is not written at all. (This was 19 while the engine fell
  // back to scoring against the whole live inventory — those extra four were
  // confident-looking matches on unrelated equipment.)
  assert.equal(res.body.suggested, 15);

  const ledgerAfter = (await db.query(
    "SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = 'mappings_suggested'", [pid])).rows[0].c;
  assert.equal(ledgerAfter, ledgerBefore + 1);

  const lockedAfter = (await db.query(
    `SELECT m.mapping_id, m.state, m.confidence, m.live_point_id FROM mapping m
     WHERE m.project_id = $1 AND m.state IN ('proposed','verified','failed')`, [pid])).rows;
  assert.deepEqual(lockedAfter, lockedBefore);
});

test('suggested mappings carry confidence, breakdown and up to 3 candidates', async () => {
  const res = await as(mgr).get(`/api/v1/projects/${pid}/mappings?state=suggested`);
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 15);
  for (const m of res.body) {
    assert.equal(m.suggested_by, 'engine:v1.0');
    assert.equal(typeof m.confidence, 'number');
    for (const k of ['token_sim', 'unit_match', 'type_match', 'device_locality']) {
      assert.equal(typeof m.score_breakdown[k], 'number', `${m.design_point.name}.${k}`);
    }
    assert.ok(Array.isArray(m.candidates) && m.candidates.length >= 1 && m.candidates.length <= 3);
    // the assigned live point is one of the design point's top candidates
    // (not necessarily #1 — greedy one-to-one may consume the top candidate
    // for a better-scoring sibling pair)
    assert.ok(m.candidates.some((c) => c.live_point_id === m.live_point.live_point_id));
    assert.equal(m.state, 'suggested');
  }
});

test('known pair CH-01_CHWST -> CH01.CHW.ST scores >= 0.85', async () => {
  const { rows } = await db.query(
    `SELECT m.state, m.confidence, lp.raw_name FROM mapping m
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     LEFT JOIN live_point lp ON lp.live_point_id = m.live_point_id
     WHERE m.project_id = $1 AND dp.name = 'CH-01_CHWST'`, [pid]);
  assert.equal(rows[0].state, 'suggested');
  assert.equal(rows[0].raw_name, 'CH01.CHW.ST');
  assert.ok(rows[0].confidence >= 0.85, `confidence ${rows[0].confidence}`);
});

test('scoped suggest with equipment_id only re-scores that equipment', async () => {
  const { rows: eq } = await db.query(
    "SELECT equipment_id FROM equipment WHERE project_id = $1 AND tag = 'CH-02'", [pid]);
  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/suggest`).send({ equipment_id: eq[0].equipment_id });
  assert.equal(res.status, 200);
  assert.equal(res.body.scored, (await db.query(
    `SELECT COUNT(*)::int AS c FROM mapping m JOIN design_point dp ON dp.design_point_id = m.design_point_id
     WHERE dp.equipment_id = $1 AND m.state IN ('unmapped','suggested')`, [eq[0].equipment_id])).rows[0].c);
});

test('suggest RBAC: technician -> 403, anonymous -> 401', async () => {
  const asTech = await as(tech).post(`/api/v1/projects/${pid}/mappings/suggest`).send({});
  assert.equal(asTech.status, 403);
  const anon = await supertest(app).post(`/api/v1/projects/${pid}/mappings/suggest`).send({});
  assert.equal(anon.status, 401);
});

test('match_label: approving a suggested mapping captures feature vector + outcome', async () => {
  const { rows } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'suggested' ORDER BY mapping_id LIMIT 1", [pid]);
  const mid = rows[0].mapping_id;
  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/${mid}/approve`).send({});
  assert.equal(res.status, 200);
  const labels = (await db.query(
    'SELECT outcome, actor_id, feature_json FROM match_label WHERE project_id = $1 AND mapping_id = $2', [pid, mid])).rows;
  assert.equal(labels.length, 1);
  assert.equal(labels[0].outcome, 'approved');
  assert.ok(labels[0].actor_id);
  assert.ok('confidence' in labels[0].feature_json);
  assert.ok(labels[0].feature_json.score_breakdown);
});

test('match_label: reject and manual assign also capture labels', async () => {
  const { rows: sug } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'suggested' ORDER BY mapping_id DESC LIMIT 1", [pid]);
  const res1 = await as(mgr).post(`/api/v1/projects/${pid}/mappings/${sug[0].mapping_id}/reject`).send({});
  assert.equal(res1.status, 200);
  const { rows: unm } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'unmapped' ORDER BY mapping_id LIMIT 1", [pid]);
  // A live point no other mapping holds: one live point backs at most one
  // design point, so assigning a already-claimed one is a 409 by design.
  const { rows: lp } = await db.query(
    `SELECT lp.live_point_id FROM live_point lp
     JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     JOIN gateway g ON g.gateway_id = ld.gateway_id
     WHERE g.project_id = $1
       AND lp.live_point_id NOT IN (
         SELECT live_point_id FROM mapping WHERE project_id = $1 AND live_point_id IS NOT NULL)
     ORDER BY lp.live_point_id LIMIT 1`, [pid]);
  const res2 = await as(mgr)
    .post(`/api/v1/projects/${pid}/mappings/${unm[0].mapping_id}/assign`)
    .send({ live_point_id: lp[0].live_point_id });
  assert.equal(res2.status, 200);
  const outcomes = (await db.query(
    'SELECT outcome FROM match_label WHERE project_id = $1 AND mapping_id = ANY($2) ORDER BY label_id',
    [pid, [sug[0].mapping_id, unm[0].mapping_id]])).rows.map((r) => r.outcome);
  assert.deepEqual(outcomes, ['rejected', 'assigned']);
});
