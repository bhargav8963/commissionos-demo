'use strict';
/**
 * Chaos / concurrency suite (spec H1 "concurrent verify/approve races", G4).
 *
 * These are the tests that were missing when the code shipped: every defect
 * covered here passed the existing suite, because nothing ever issued two
 * requests at the same time.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { app, db, login, reseed, projectId, USERS } = require('./helpers');
const supertest = require('supertest');

let pid, mgr, tech;

test.before(async () => {
  await reseed();
  pid = await projectId();
  mgr = await login(USERS.priya);
  tech = await login(USERS.marcus);
});
test.after(() => db.close());

const as = (cookie) => supertest.agent(app).set('Cookie', `cos_session=${cookie}`);
const base = () => `/api/v1/projects/${pid}`;

async function packageForTech() {
  const { rows } = await db.query(
    `SELECT wp.package_id FROM work_package wp
      JOIN app_user u ON u.user_id = wp.assignee_id
     WHERE wp.project_id = $1 AND u.email = $2 ORDER BY wp.package_id LIMIT 1`,
    [pid, USERS.marcus]
  );
  return rows[0].package_id;
}

async function verifiableMapping(pkgId) {
  const { rows } = await db.query(
    `SELECT wi.mapping_id FROM work_item wi
       JOIN mapping m ON m.mapping_id = wi.mapping_id
      WHERE wi.package_id = $1 AND m.state NOT IN ('verified', 'failed')
      ORDER BY wi.sequence LIMIT 1`,
    [pkgId]
  );
  return rows[0].mapping_id;
}

const chainValid = async () => (await as(mgr).get(`${base()}/ledger/verify`)).body;

// --------------------------------------------------------------- ledger fork
test('concurrent approvals keep the ledger hash chain intact', async () => {
  const before = await chainValid();
  assert.equal(before.valid, true);

  const { rows } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'suggested' ORDER BY mapping_id LIMIT 6",
    [pid]
  );
  assert.ok(rows.length >= 2, 'fixture needs several suggested mappings');

  // Fired together: without a lock around the chain-head read these all chain
  // off the same head and the append-only ledger is permanently forked.
  const results = await Promise.all(
    rows.map((r) => as(mgr).post(`${base()}/mappings/${r.mapping_id}/approve`).send({}).then((res) => res.status))
  );
  assert.deepEqual([...new Set(results)], [200], `all approvals should succeed: ${results}`);

  const after = await chainValid();
  assert.equal(after.valid, true, 'chain must still verify after concurrent appends');
  assert.equal(after.entries, before.entries + rows.length);
});

test('concurrent verification events keep the chain intact', async () => {
  const pkgId = await packageForTech();
  const before = await chainValid();
  const { rows } = await db.query(
    `SELECT wi.mapping_id FROM work_item wi
       JOIN mapping m ON m.mapping_id = wi.mapping_id
      WHERE wi.package_id = $1 AND m.state NOT IN ('verified', 'failed')
      ORDER BY wi.sequence LIMIT 4`,
    [pkgId]
  );
  assert.ok(rows.length >= 2, 'fixture needs several unverified work items');

  const results = await Promise.all(
    rows.map((r) =>
      as(tech).post(`${base()}/work-packages/${pkgId}/events`).send({
        mapping_id: r.mapping_id,
        event_type: 'verify_pass',
        client_event_uuid: crypto.randomUUID(),
        recorded_value: { value: 55.2, units: '°F' },
      }).then((res) => res.status)
    )
  );
  assert.deepEqual([...new Set(results)], [200], `all verifications should succeed: ${results}`);
  assert.equal((await chainValid()).valid, true);
});

// ------------------------------------------------------- idempotent replay
test('concurrent replay of one client_event_uuid → duplicate, never 500 (G4)', async () => {
  const pkgId = await packageForTech();
  const mappingId = await verifiableMapping(pkgId);
  const uuid = crypto.randomUUID();
  const body = {
    mapping_id: mappingId,
    event_type: 'verify_pass',
    client_event_uuid: uuid,
    recorded_value: { value: 51.1, units: '°F' },
  };

  // The PWA retrying a flaky flush, or two devices draining one queue.
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => as(tech).post(`${base()}/work-packages/${pkgId}/events`).send(body))
  );
  const statuses = responses.map((r) => r.status);
  assert.deepEqual([...new Set(statuses)], [200], `no request may fail: ${statuses}`);

  const ids = new Set(responses.map((r) => r.body.event_id));
  assert.equal(ids.size, 1, 'every response must name the same event');
  assert.equal(responses.filter((r) => r.body.duplicate).length, responses.length - 1);

  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS c FROM verification_event WHERE project_id = $1 AND client_event_uuid = $2',
    [pid, uuid]
  );
  assert.equal(rows[0].c, 1, 'exactly one event row is written');
});

test('the same client_event_uuid may be used in a different project', async () => {
  // client_event_uuid was globally UNIQUE, so one tenant could probe — and
  // silently suppress — another tenant's events.
  const uuid = crypto.randomUUID();
  const pkgId = await packageForTech();
  const mappingId = await verifiableMapping(pkgId);
  const first = await as(tech).post(`${base()}/work-packages/${pkgId}/events`).send({
    mapping_id: mappingId, event_type: 'verify_pass', client_event_uuid: uuid,
  });
  assert.equal(first.status, 200);

  const other = await db.query(
    "INSERT INTO project (org_id, name, site) VALUES ((SELECT org_id FROM project WHERE project_id = $1), 'Other', 'X') RETURNING project_id",
    [pid]
  );
  const otherPid = other.rows[0].project_id;
  const { rows: dup } = await db.query(
    `INSERT INTO verification_event (project_id, mapping_id, event_type, occurred_at, client_event_uuid)
     VALUES ($1, $2, 'verify_pass', now(), $3) RETURNING event_id`,
    [otherPid, mappingId, uuid]
  );
  assert.ok(dup[0].event_id, 'the uuid is free in another project');
  await db.query('DELETE FROM verification_event WHERE event_id = $1', [dup[0].event_id]);
  await db.query('DELETE FROM project WHERE project_id = $1', [otherPid]);
});

// -------------------------------------------------------- Idempotency-Key
test('Idempotency-Key replays the stored response instead of re-running', async () => {
  const { rows } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'suggested' ORDER BY mapping_id LIMIT 1",
    [pid]
  );
  const key = `test-${crypto.randomUUID()}`;
  const url = `${base()}/mappings/${rows[0].mapping_id}/reject`;

  const first = await as(mgr).post(url).set('Idempotency-Key', key).send({ reason: 'first' });
  assert.equal(first.status, 200);
  const before = (await db.query(
    "SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = 'mapping_rejected'", [pid]
  )).rows[0].c;

  const replay = await as(mgr).post(url).set('Idempotency-Key', key).send({ reason: 'first' });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.body, first.body);

  const after = (await db.query(
    "SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = 'mapping_rejected'", [pid]
  )).rows[0].c;
  assert.equal(after, before, 'the replay must not write a second ledger event');
});

test('an Idempotency-Key cannot be reused for a different endpoint', async () => {
  const key = `test-${crypto.randomUUID()}`;
  const { rows } = await db.query(
    "SELECT mapping_id FROM mapping WHERE project_id = $1 AND state = 'suggested' ORDER BY mapping_id LIMIT 2", [pid]
  );
  const a = await as(mgr).post(`${base()}/mappings/${rows[0].mapping_id}/approve`).set('Idempotency-Key', key).send({});
  assert.equal(a.status, 200);
  const b = await as(mgr).post(`${base()}/mappings/${rows[1].mapping_id}/approve`).set('Idempotency-Key', key).send({});
  assert.equal(b.status, 409);
});
