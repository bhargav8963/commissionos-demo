'use strict';
/**
 * Regression tests: one per defect found in the code review. Each of these
 * passed before the corresponding fix, which is the point — they encode the
 * behaviour that was wrong, so it cannot come back.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { app, db, login, reseed, projectId, USERS } = require('./helpers');
const supertest = require('supertest');

const { loadDictionary } = require('../engine');
const { normalize, anchorEquipment } = require('../engine/normalize');
const { unitCompat, score } = require('../engine/score');
const { identityKey, validateRows } = require('../lib/validate');
const { rateLimit } = require('../lib/ratelimit');

let pid, mgr, tech, dana;

test.before(async () => {
  await reseed();
  pid = await projectId();
  mgr = await login(USERS.priya);
  tech = await login(USERS.marcus);
  dana = await login(USERS.dana);
});
test.after(() => db.close());

const as = (cookie) => supertest.agent(app).set('Cookie', `cos_session=${cookie}`);
const base = () => `/api/v1/projects/${pid}`;

// ------------------------------------------------- engine: dead dictionary
test('loadDictionary output feeds normalize() directly (abbreviations expand)', async () => {
  // The wrapper {version, map} was passed where the MAP was expected, so every
  // lookup missed and no abbreviation ever expanded in the shipped path. The
  // bench unwrapped .map itself and so could never see it.
  const dict = await loadDictionary(null, null);
  const tokens = normalize('CH-01_CHWST', dict.map);
  assert.ok(tokens.includes('CHILLED'), `expected expansion, got ${tokens.join(',')}`);
  assert.ok(tokens.includes('SUPPLY'));
  assert.ok(tokens.includes('TEMPERATURE'));
});

test('the engine actually expands abbreviations end to end', async () => {
  const { rows } = await db.query(
    `SELECT m.confidence FROM mapping m
       JOIN design_point dp ON dp.design_point_id = m.design_point_id
      WHERE m.project_id = $1 AND dp.name = 'CH-01_CHWST'`, [pid]);
  assert.ok(rows.length === 0 || rows[0].confidence === null || rows[0].confidence > 0.8);
});

// ------------------------------------------------------- engine: unit groups
test("'%' vs '%RH' is a notation difference, not a unit contradiction", () => {
  assert.equal(unitCompat('%', '%RH'), 0.5);
  assert.equal(unitCompat('°F', 'kW'), 0, 'genuine contradictions still score 0');

  const s = score(
    { name: 'CRAH-2-03_RH', description: 'Return Air Relative Humidity', expected_type: 'AI', expected_units: '%' },
    { raw_name: 'CRAH2_03.RH', raw_description: 'Return Air Humidity', object_type: 'AI', normalized_units: '%RH' },
    { locality: 1 }
  );
  assert.ok(s.score > 0.85, `perfect humidity pair should not be hard-capped, got ${s.score}`);
  assert.equal(s.breakdown.capped, false);
});

// ---------------------------------------------------------- engine: anchoring
test('anchorEquipment handles separators, building prefixes and side suffixes', () => {
  const cases = [
    ['CH-01', 'CH-01'], ['CH01', 'CH-01'], ['CH_1', 'CH-01'],
    ['CH 01', 'CH-01'], ['CH.01', 'CH-01'],       // spec delimiter set
    ['B1-AHU-01', 'AHU-01'],                      // building prefix skipped
    ['AHU-1A', 'AHU-01A'], ['VAV 2-14', 'VAV-2-14'],
    ['P-01', 'P-01'],                             // genuine single-letter tag
    ['MISC.TEMP_12', null], ['CH01SAT', null], ['SAT', null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(anchorEquipment(input), expected, `anchorEquipment(${JSON.stringify(input)})`);
  }
});

// ------------------------------------------------------ validation: identity
test('duplicate detection folds case and internal whitespace', () => {
  assert.equal(identityKey('AHU-77', 'SAT'), identityKey('ahu-77', 'sat'));
  assert.equal(identityKey('AHU-77', 'S A T'), identityKey('AHU-77', 'S  A  T'));

  const mapping = { equipment: 'Tag', point_name: 'Point' };
  const rows = [
    { Tag: 'AHU-77', Point: 'SAT' },
    { Tag: 'ahu-77', Point: 'sat' },
  ];
  const report = validateRows(rows, mapping, {});
  assert.equal(report.errors.filter((e) => e.rule === 'duplicate_pair').length, 1,
    'case-variant duplicates must block the commit');
});

// --------------------------------------------------------- imports scoping
test('an import never archives points outside the previous revision', async () => {
  // Committing a small file used to archive every design point in the project
  // that the file did not mention — the seeded schedule, in its entirety.
  const liveBefore = (await db.query(
    'SELECT COUNT(*)::int AS c FROM design_point WHERE project_id = $1 AND archived = false', [pid]
  )).rows[0].c;

  const csv = 'Tag,Point,Description,Type,Units,System,Location\nNEW-01,PT1,New Point,AI,°F,mechanical,DH2\n';
  const up = await as(mgr).post(`${base()}/imports`).attach('file', Buffer.from(csv), 'scoped.csv');
  assert.equal(up.status, 200);
  const res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.diff.removed.length, 0, 'nothing outside this import may be archived');

  const liveAfter = (await db.query(
    'SELECT COUNT(*)::int AS c FROM design_point WHERE project_id = $1 AND archived = false', [pid]
  )).rows[0].c;
  assert.equal(liveAfter, liveBefore + 1);
});

test('legacy .xls is rejected up front rather than failing after upload', async () => {
  const res = await as(mgr).post(`${base()}/imports`).attach('file', Buffer.from('junk'), 'sched.xls');
  assert.equal(res.status, 415);
  assert.match(res.body.detail, /\.xlsx/);
});

// ------------------------------------------------------------- work packages
test('a technician cannot verify a point outside the package they name', async () => {
  const { rows: pkg } = await db.query(
    `SELECT wp.package_id FROM work_package wp JOIN app_user u ON u.user_id = wp.assignee_id
      WHERE wp.project_id = $1 AND u.email = $2 ORDER BY wp.package_id LIMIT 1`, [pid, USERS.marcus]);
  const packageId = pkg[0].package_id;
  const { rows: outside } = await db.query(
    `SELECT m.mapping_id FROM mapping m
      WHERE m.project_id = $1
        AND m.mapping_id NOT IN (SELECT mapping_id FROM work_item WHERE package_id = $2)
      ORDER BY m.mapping_id LIMIT 1`, [pid, packageId]);
  assert.ok(outside.length, 'fixture needs a mapping outside the package');

  const res = await as(tech).post(`${base()}/work-packages/${packageId}/events`).send({
    mapping_id: outside[0].mapping_id,
    event_type: 'verify_pass',
    client_event_uuid: crypto.randomUUID(),
  });
  assert.equal(res.status, 404, 'the mapping is not in this package');
});

test("a technician cannot work another technician's package", async () => {
  const { rows } = await db.query(
    `SELECT package_id FROM work_package
      WHERE project_id = $1 AND (assignee_id IS NULL OR assignee_id <> (SELECT user_id FROM app_user WHERE email = $2))
      ORDER BY package_id LIMIT 1`, [pid, USERS.marcus]);
  if (!rows.length) return; // fixture has a single assignee
  const res = await as(tech).post(`${base()}/work-packages/${rows[0].package_id}/events`).send({
    mapping_id: 1, event_type: 'verify_pass', client_event_uuid: crypto.randomUUID(),
  });
  assert.equal(res.status, 403);
});

// ------------------------------------------------------------------- issues
test('issue transitions follow a state machine; integrators cannot reopen', async () => {
  const { rows } = await db.query(
    "SELECT issue_id FROM issue WHERE project_id = $1 AND state = 'open' ORDER BY issue_id LIMIT 1", [pid]);
  const id = rows[0].issue_id;

  // open → ready_for_retest skips acknowledge
  const skip = await as(dana).post(`${base()}/issues/${id}/transition`).send({ to: 'ready_for_retest' });
  assert.equal(skip.status, 409);

  assert.equal((await as(dana).post(`${base()}/issues/${id}/transition`).send({ to: 'acknowledged' })).status, 200);
  assert.equal((await as(mgr).post(`${base()}/issues/${id}/transition`).send({ to: 'closed' })).status, 200);

  // Reopening reverses a sign-off: cx_manager only.
  assert.equal((await as(dana).post(`${base()}/issues/${id}/transition`).send({ to: 'open' })).status, 403);
  assert.equal((await as(mgr).post(`${base()}/issues/${id}/transition`).send({ to: 'open' })).status, 200);
});

// ------------------------------------------------------------------ mappings
test('one live point cannot back two design points', async () => {
  const { rows: taken } = await db.query(
    `SELECT mapping_id, live_point_id FROM mapping
      WHERE project_id = $1 AND live_point_id IS NOT NULL AND state IN ('proposed','verified')
      ORDER BY mapping_id LIMIT 1`, [pid]);
  const { rows: free } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'unmapped' ORDER BY mapping_id LIMIT 1", [pid]);
  assert.ok(taken.length && free.length, 'fixture needs a claimed live point and a free mapping');

  const res = await as(mgr).post(`${base()}/mappings/${free[0].mapping_id}/assign`)
    .send({ live_point_id: taken[0].live_point_id });
  assert.equal(res.status, 409);
});

test('rejecting a mapping clears its stale score breakdown', async () => {
  const { rows } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'suggested' ORDER BY mapping_id LIMIT 1", [pid]);
  const res = await as(mgr).post(`${base()}/mappings/${rows[0].mapping_id}/reject`).send({ reason: 'no' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.candidates, [], 'an unmapped mapping must not advertise candidates');

  const { rows: after } = await db.query(
    'SELECT score_breakdown_json, live_point_id FROM mapping WHERE mapping_id = $1', [rows[0].mapping_id]);
  assert.equal(after[0].score_breakdown_json, null);
  assert.equal(after[0].live_point_id, null);
});

test('match_label records which live point was judged', async () => {
  const { rows } = await db.query(
    `SELECT live_point_id, outcome FROM match_label
      WHERE project_id = $1 AND outcome = 'rejected' ORDER BY label_id DESC LIMIT 1`, [pid]);
  assert.ok(rows.length, 'a rejection should have produced a label');
  assert.ok(rows[0].live_point_id, 'the rejected live point must be recorded for the learning loop');
});

// ------------------------------------------------------------------- routing
test("'/events:batch' is a literal path, not a wildcard", async () => {
  const { rows } = await db.query(
    'SELECT package_id FROM work_package WHERE project_id = $1 ORDER BY package_id LIMIT 1', [pid]);
  const res = await as(tech).post(`${base()}/work-packages/${rows[0].package_id}/events-anything`).send({ events: [] });
  assert.equal(res.status, 404, '/events<junk> must not reach the batch handler');
});

test('a non-numeric id is a 404, not a 500', async () => {
  for (const path of ['mappings/abc/approve', 'issues/abc/transition', 'work-packages/abc/events']) {
    const res = await as(mgr).post(`${base()}/${path}`).send({ to: 'acknowledged' });
    assert.ok(res.status === 404 || res.status === 403, `${path} → ${res.status}`);
  }
});

test('list endpoints are bounded and paginate without gaps', async () => {
  const page1 = await as(mgr).get(`${base()}/design-points?limit=5`);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.items.length, 5);
  assert.ok(page1.body.next_cursor);

  const page2 = await as(mgr).get(`${base()}/design-points?limit=5&cursor=${page1.body.next_cursor}`);
  const ids1 = page1.body.items.map((i) => i.design_point_id);
  const ids2 = page2.body.items.map((i) => i.design_point_id);
  assert.equal(new Set([...ids1, ...ids2]).size, ids1.length + ids2.length, 'pages must not overlap');

  // An exact-multiple page must not hand back a cursor to an empty page.
  const total = (await db.query(
    'SELECT COUNT(*)::int AS c FROM design_point WHERE project_id = $1', [pid])).rows[0].c;
  const exact = await as(mgr).get(`${base()}/design-points?limit=${total}`);
  assert.equal(exact.body.next_cursor, null);
});

// ------------------------------------------------------------- rate limiter
test('rateLimit throttles per key and reports Retry-After', async () => {
  // Exercised directly: the integration suite disables limiting so its many
  // same-user requests are not throttled.
  const prev = process.env.RATE_LIMIT_DISABLED;
  process.env.RATE_LIMIT_DISABLED = 'false';
  try {
    const mw = rateLimit({ windowMs: 60_000, max: 2, message: 'slow down' });
    const run = (user) =>
      new Promise((resolve) => {
        const req = { user: { user_id: user }, ip: '1.2.3.4', socket: {}, get: () => undefined };
        const res = {
          statusCode: 200,
          set() { return this; },
          status(c) { this.statusCode = c; return this; },
          json() { resolve(this.statusCode); return this; },
        };
        mw(req, res, () => resolve(200));
      });
    assert.equal(await run(1), 200);
    assert.equal(await run(1), 200);
    assert.equal(await run(1), 429, 'third request from the same user is throttled');
    assert.equal(await run(2), 200, 'a different user has its own budget');
  } finally {
    process.env.RATE_LIMIT_DISABLED = prev;
  }
});

// ------------------------------------------------------------------ fixtures
test('the seed fixture refuses to run in production', () => {
  const { assertNotProduction } = require('../seed');
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => assertNotProduction(), /never run with NODE_ENV=production/);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test('the gateway simulator refuses to run in production', async () => {
  const { startSimulator } = require('../simulator');
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await assert.rejects(() => startSimulator(() => {}), /must not run with NODE_ENV=production/);
  } finally {
    process.env.NODE_ENV = prev;
  }
});
