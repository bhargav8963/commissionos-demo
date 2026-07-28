'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid;
let cookies = {};

test.before(async () => {
  reseed();
  pid = await projectId();
  for (const [name, email] of Object.entries(USERS)) cookies[name] = await login(email);
});
test.after(() => db.close());

const as = (who) => supertest.agent(app).set('Cookie', `cos_session=${cookies[who]}`);

async function mappingIn(state) {
  const { rows } = await db.query(
    'SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = $2 LIMIT 1', [pid, state]);
  return rows[0].mapping_id;
}

// Issue transitions are now a real state machine, so a test must pick an issue
// in the state whose transition it is exercising (the old helper accepted
// 'open' OR 'acknowledged' and then always sent 'acknowledged').
async function issueInState(state = 'open') {
  const { rows } = await db.query(
    'SELECT issue_id FROM issue WHERE project_id = $1 AND state = $2 ORDER BY issue_id LIMIT 1', [pid, state]);
  assert.ok(rows.length, `fixture needs an issue in state '${state}'`);
  return rows[0].issue_id;
}
const openIssue = () => issueInState('open');

/** Any issue that is not already closed (every such state may go → closed). */
async function closableIssue() {
  const { rows } = await db.query(
    "SELECT issue_id FROM issue WHERE project_id = $1 AND state <> 'closed' ORDER BY issue_id LIMIT 1", [pid]);
  assert.ok(rows.length, 'fixture needs a non-closed issue');
  return rows[0].issue_id;
}

/** Any issue — for tests asserting a 403, which is decided before state. */
async function anyIssue() {
  const { rows } = await db.query(
    'SELECT issue_id FROM issue WHERE project_id = $1 ORDER BY issue_id LIMIT 1', [pid]);
  return rows[0].issue_id;
}

/** A live point no mapping holds (one live point backs one design point). */
async function freeLivePoint() {
  const { rows } = await db.query(
    `SELECT lp.live_point_id FROM live_point lp
     JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     JOIN gateway g ON g.gateway_id = ld.gateway_id
     WHERE g.project_id = $1
       AND lp.live_point_id NOT IN (
         SELECT live_point_id FROM mapping WHERE project_id = $1 AND live_point_id IS NOT NULL)
     ORDER BY lp.live_point_id LIMIT 1`, [pid]);
  assert.ok(rows.length, 'fixture needs an unmapped live point');
  return rows[0].live_point_id;
}

async function packageId() {
  const { rows } = await db.query('SELECT package_id FROM work_package WHERE project_id = $1 LIMIT 1', [pid]);
  return rows[0].package_id;
}

const sampleEvent = (mappingId) => ({
  mapping_id: mappingId,
  event_type: 'verify_pass',
  client_event_uuid: `rbac-${Math.random().toString(36).slice(2)}`,
  recorded_value: { value: 55.0, units: '°F', quality: 'good' },
});

test('technician CAN post events (events.verify)', async () => {
  const res = await as('marcus')
    .post(`/api/v1/projects/${pid}/work-packages/${await packageId()}/events`)
    .send(sampleEvent(await mappingIn('proposed')));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test('technician CANNOT approve mappings (403 problem+json)', async () => {
  const res = await as('marcus')
    .post(`/api/v1/projects/${pid}/mappings/${await mappingIn('suggested')}/approve`)
    .send({});
  assert.equal(res.status, 403);
  assert.match(res.headers['content-type'], /application\/problem\+json/);
});

test('integrator CAN acknowledge issues (issues.transition)', async () => {
  const res = await as('dana')
    .post(`/api/v1/projects/${pid}/issues/${await openIssue()}/transition`)
    .send({ to: 'acknowledged' });
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'acknowledged');
});

test('integrator CANNOT close issues (403)', async () => {
  const res = await as('dana')
    .post(`/api/v1/projects/${pid}/issues/${await openIssue()}/transition`)
    .send({ to: 'closed' });
  assert.equal(res.status, 403);
});

test('cx_manager CAN close issues (issues.close)', async () => {
  const res = await as('priya')
    .post(`/api/v1/projects/${pid}/issues/${await openIssue()}/transition`)
    .send({ to: 'closed' });
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'closed');
});

test('owner_viewer can GET everything but POST nothing', async () => {
  for (const p of ['dashboard', 'equipment', 'design-points', 'gateways', 'live-points', 'mappings', 'work-packages', 'issues', 'ledger', 'ledger/verify']) {
    const res = await as('sam').get(`/api/v1/projects/${pid}/${p}`);
    assert.equal(res.status, 200, `GET ${p}`);
  }
  const posts = [
    [`/api/v1/projects/${pid}/mappings/${await mappingIn('suggested')}/approve`, {}],
    [`/api/v1/projects/${pid}/issues/${await anyIssue()}/transition`, { to: 'acknowledged' }],
    [`/api/v1/projects/${pid}/work-packages/${await packageId()}/events`, sampleEvent(await mappingIn('proposed'))],
  ];
  for (const [p, body] of posts) {
    const res = await as('sam').post(p).send(body);
    assert.equal(res.status, 403, `POST ${p}`);
  }
});

test('cx_manager can do all: approve, reject, assign, verify, close', async () => {
  const a = await as('priya')
    .post(`/api/v1/projects/${pid}/mappings/${await mappingIn('suggested')}/approve`)
    .send({});
  assert.equal(a.status, 200);

  const r = await as('priya')
    .post(`/api/v1/projects/${pid}/mappings/${await mappingIn('suggested')}/reject`)
    .send({ reason: 'no match' });
  assert.equal(r.status, 200);

  const s = await as('priya')
    .post(`/api/v1/projects/${pid}/mappings/${await mappingIn('unmapped')}/assign`)
    .send({ live_point_id: await freeLivePoint() });
  assert.equal(s.status, 200);

  const e = await as('priya')
    .post(`/api/v1/projects/${pid}/work-packages/${await packageId()}/events`)
    .send(sampleEvent(await mappingIn('proposed')));
  assert.equal(e.status, 200);

  const c = await as('priya')
    .post(`/api/v1/projects/${pid}/issues/${await closableIssue()}/transition`)
    .send({ to: 'closed' });
  assert.equal(c.status, 200);
});
