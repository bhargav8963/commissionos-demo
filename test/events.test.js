'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid, pkgId, cookie;

test.before(async () => {
  reseed();
  pid = await projectId();
  cookie = await login(USERS.marcus);
  const { rows } = await db.query('SELECT package_id FROM work_package WHERE project_id = $1 LIMIT 1', [pid]);
  pkgId = rows[0].package_id;
});
test.after(() => db.close());

const post = (path, body) =>
  supertest(app).post(path).set('Cookie', `cos_session=${cookie}`).send(body);
const eventsUrl = () => `/api/v1/projects/${pid}/work-packages/${pkgId}/events`;

async function mappingIn(state) {
  const { rows } = await db.query(
    'SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = $2 ORDER BY mapping_id LIMIT 1', [pid, state]);
  return rows[0].mapping_id;
}
const ledgerCount = async () =>
  (await db.query('SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1', [pid])).rows[0].c;
const mappingState = async (id) =>
  (await db.query('SELECT state FROM mapping WHERE mapping_id = $1', [id])).rows[0].state;

test('verify_pass updates mapping to verified and grows the ledger', async () => {
  const mid = await mappingIn('proposed');
  const before = await ledgerCount();
  const res = await post(eventsUrl(), {
    mapping_id: mid, event_type: 'verify_pass', client_event_uuid: 'evt-pass-1',
    recorded_value: { value: 55.1, units: '°F', quality: 'good' },
    reference_value: { value: 55.0, units: '°F', source: 'calibrated handheld' },
    note: 'Point-to-point OK',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.event_id);
  assert.equal(await mappingState(mid), 'verified');
  assert.equal(await ledgerCount(), before + 1);
  // actor comes from the session, never the body
  const { rows } = await db.query(
    'SELECT u.full_name FROM verification_event ve JOIN app_user u ON u.user_id = ve.actor_id WHERE ve.event_id = $1',
    [res.body.event_id]);
  assert.equal(rows[0].full_name, 'Marcus Torres');
});

test('idempotency: same client_event_uuid twice → duplicate:true, no extra ledger rows', async () => {
  const mid = await mappingIn('proposed');
  const body = { mapping_id: mid, event_type: 'verify_pass', client_event_uuid: 'evt-dup-1' };
  const first = await post(eventsUrl(), body);
  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, undefined);
  const before = await ledgerCount();
  const second = await post(eventsUrl(), body);
  assert.equal(second.status, 200);
  assert.deepEqual({ ok: second.body.ok, duplicate: second.body.duplicate, event_id: second.body.event_id },
    { ok: true, duplicate: true, event_id: first.body.event_id });
  assert.equal(await ledgerCount(), before);
});

test('verify_fail opens an issue with an incrementing issue_number', async () => {
  const { rows } = await db.query('SELECT COALESCE(MAX(issue_number),0)::int AS n FROM issue WHERE project_id = $1', [pid]);
  const expected = rows[0].n + 1;
  const mid = await mappingIn('proposed');
  const res = await post(eventsUrl(), {
    mapping_id: mid, event_type: 'verify_fail', client_event_uuid: 'evt-fail-1',
    failure_reason: 'No response',
    recorded_value: { value: null, units: '°F', quality: 'stale' },
    reference_value: { value: 45.0, units: '°F', source: 'applied source (calibrated)' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.issue_number, expected);
  assert.equal(await mappingState(mid), 'failed');
  const { rows: iss } = await db.query('SELECT state FROM issue WHERE issue_id = $1', [res.body.issue_id]);
  assert.equal(iss[0].state, 'open');
});

test('batch endpoint processes N events including one duplicate', async () => {
  const [m1, m2] = [await mappingIn('proposed'), (await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'proposed' ORDER BY mapping_id OFFSET 1 LIMIT 1", [pid])).rows[0].mapping_id];
  const res = await post(`${eventsUrl()}:batch`, {
    events: [
      { mapping_id: m1, event_type: 'verify_pass', client_event_uuid: 'evt-batch-1' },
      { mapping_id: m1, event_type: 'verify_pass', client_event_uuid: 'evt-batch-1' }, // duplicate of the first
      { mapping_id: m2, event_type: 'verify_fail', client_event_uuid: 'evt-batch-2', failure_reason: 'Wrong point responds' },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.results.length, 3);
  assert.equal(res.body.results[0].ok, true);
  assert.equal(res.body.results[0].duplicate, undefined);
  assert.deepEqual({ ok: res.body.results[1].ok, duplicate: res.body.results[1].duplicate, event_id: res.body.results[1].event_id },
    { ok: true, duplicate: true, event_id: res.body.results[0].event_id });
  assert.equal(res.body.results[2].ok, true);
  assert.ok(res.body.results[2].issue_number);
  assert.equal(await mappingState(m1), 'verified');
  assert.equal(await mappingState(m2), 'failed');
});

test('batch endpoint rejects a non-array body with 400', async () => {
  const res = await post(`${eventsUrl()}:batch`, { events: 'nope' });
  assert.equal(res.status, 400);
});

test('single event on an unknown mapping → 404; missing fields → 400', async () => {
  const nf = await post(eventsUrl(), { mapping_id: 999999, event_type: 'verify_pass', client_event_uuid: 'evt-x' });
  assert.equal(nf.status, 404);
  const bad = await post(eventsUrl(), { mapping_id: 1 });
  assert.equal(bad.status, 400);
});
