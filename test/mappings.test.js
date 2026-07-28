'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid, mgr, tech;

test.before(async () => {
  reseed();
  pid = await projectId();
  mgr = await login(USERS.priya);
  tech = await login(USERS.marcus);
});
test.after(() => db.close());

const as = (cookie) => supertest.agent(app).set('Cookie', `cos_session=${cookie}`);

async function mappingIn(state) {
  const { rows } = await db.query(
    'SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = $2 ORDER BY mapping_id LIMIT 1', [pid, state]);
  return rows[0].mapping_id;
}
const ledgerKinds = async (kind) =>
  (await db.query('SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = $2', [pid, kind])).rows[0].c;

test('approve → proposed + ledger entry', async () => {
  const mid = await mappingIn('suggested');
  const before = await ledgerKinds('mapping_approved');
  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/${mid}/approve`).send({});
  assert.equal(res.status, 200);
  assert.equal(res.body.mapping_id, mid);
  assert.equal(res.body.state, 'proposed');
  assert.equal(await ledgerKinds('mapping_approved'), before + 1);
});

test('reject → unmapped + ledger entry, live point detached', async () => {
  const mid = await mappingIn('suggested');
  const before = await ledgerKinds('mapping_rejected');
  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/${mid}/reject`).send({ reason: 'wrong unit' });
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'unmapped');
  assert.equal(res.body.live_point, null);
  assert.equal(await ledgerKinds('mapping_rejected'), before + 1);
});

test('assign → proposed with live_point + ledger entry', async () => {
  const mid = await mappingIn('unmapped');
  // Must be a live point no other mapping holds — see the 409 test below.
  const { rows: lp } = await db.query(
    `SELECT lp.live_point_id FROM live_point lp
     JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     JOIN gateway g ON g.gateway_id = ld.gateway_id
     WHERE g.project_id = $1
       AND lp.live_point_id NOT IN (
         SELECT live_point_id FROM mapping WHERE project_id = $1 AND live_point_id IS NOT NULL)
     ORDER BY lp.live_point_id LIMIT 1`, [pid]);
  const before = await ledgerKinds('mapping_assigned');
  const res = await as(mgr)
    .post(`/api/v1/projects/${pid}/mappings/${mid}/assign`)
    .send({ live_point_id: lp[0].live_point_id });
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'proposed');
  assert.equal(res.body.live_point.live_point_id, lp[0].live_point_id);
  assert.match(res.body.suggested_by, /^manual:Priya Nair$/);
  assert.equal(await ledgerKinds('mapping_assigned'), before + 1);
});

test('assign with a missing live_point_id → 400 problem+json', async () => {
  const mid = await mappingIn('unmapped');
  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/${mid}/assign`).send({});
  assert.equal(res.status, 400);
});

test('wrong role (technician) → 403 on approve/reject/assign', async () => {
  const sug = await mappingIn('suggested');
  const unm = await mappingIn('unmapped');
  for (const [suffix, body] of [['/approve', {}], ['/reject', {}], ['/assign', { live_point_id: 1 }]]) {
    const res = await as(tech).post(`/api/v1/projects/${pid}/mappings/${suffix === '/assign' ? unm : sug}${suffix}`).send(body);
    assert.equal(res.status, 403, suffix);
  }
});

test('unknown mapping → 404', async () => {
  const res = await as(mgr).post(`/api/v1/projects/${pid}/mappings/999999/approve`).send({});
  assert.equal(res.status, 404);
});

test('mappings list keeps array shape; paginated mode returns {items, next_cursor}', async () => {
  const plain = await as(mgr).get(`/api/v1/projects/${pid}/mappings`);
  assert.equal(plain.status, 200);
  assert.ok(Array.isArray(plain.body));

  const page1 = await as(mgr).get(`/api/v1/projects/${pid}/mappings?limit=10`);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.items.length, 10);
  assert.ok(page1.body.next_cursor);
  const page2 = await as(mgr).get(`/api/v1/projects/${pid}/mappings?limit=10&cursor=${page1.body.next_cursor}`);
  assert.equal(page2.body.items.length, 10);
  assert.ok(page2.body.items[0].mapping_id > page1.body.next_cursor);
});
