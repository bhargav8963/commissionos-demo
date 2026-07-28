'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid, dana, priya;

test.before(async () => {
  reseed();
  pid = await projectId();
  dana = await login(USERS.dana);
  priya = await login(USERS.priya);
});
test.after(() => db.close());

const as = (cookie) => supertest.agent(app).set('Cookie', `cos_session=${cookie}`);

test('open→acknowledged→ready_for_retest (mapping back to proposed)→closed, with ledger entries', async () => {
  const { rows } = await db.query(
    "SELECT issue_id, mapping_id FROM issue WHERE project_id = $1 AND state = 'open' ORDER BY issue_id LIMIT 1", [pid]);
  const issue = rows[0];
  const ledgerCount = async () =>
    (await db.query(
      "SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = 'issue_transition'", [pid])).rows[0].c;
  const before = await ledgerCount();

  const ack = await as(dana).post(`/api/v1/projects/${pid}/issues/${issue.issue_id}/transition`).send({ to: 'acknowledged' });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.state, 'acknowledged');

  const rfr = await as(dana).post(`/api/v1/projects/${pid}/issues/${issue.issue_id}/transition`).send({ to: 'ready_for_retest' });
  assert.equal(rfr.status, 200);
  const { rows: m } = await db.query('SELECT state FROM mapping WHERE mapping_id = $1', [issue.mapping_id]);
  assert.equal(m[0].state, 'proposed');

  const close = await as(priya).post(`/api/v1/projects/${pid}/issues/${issue.issue_id}/transition`).send({ to: 'closed' });
  assert.equal(close.status, 200);
  const { rows: i } = await db.query('SELECT state, closed_at FROM issue WHERE issue_id = $1', [issue.issue_id]);
  assert.equal(i[0].state, 'closed');
  assert.ok(i[0].closed_at);

  assert.equal(await ledgerCount(), before + 3);
});

test('invalid transition target → 400; unknown issue → 404', async () => {
  const { rows } = await db.query('SELECT issue_id FROM issue WHERE project_id = $1 LIMIT 1', [pid]);
  const bad = await as(dana).post(`/api/v1/projects/${pid}/issues/${rows[0].issue_id}/transition`).send({ to: 'sideways' });
  assert.equal(bad.status, 400);
  const nf = await as(dana).post(`/api/v1/projects/${pid}/issues/999999/transition`).send({ to: 'acknowledged' });
  assert.equal(nf.status, 404);
});
