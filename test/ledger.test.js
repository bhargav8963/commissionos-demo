'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid, cookie;

test.before(async () => {
  reseed();
  pid = await projectId();
  cookie = await login(USERS.priya);
});
test.after(() => db.close());

const get = (p) => supertest(app).get(p).set('Cookie', `cos_session=${cookie}`);

test('ledger/verify returns valid:true with entries>100 after seed', async () => {
  const res = await get(`/api/v1/projects/${pid}/ledger/verify`);
  assert.equal(res.status, 200);
  assert.equal(res.body.valid, true);
  assert.ok(res.body.entries > 100, `entries=${res.body.entries}`);
  assert.match(res.body.head, /^[0-9a-f]{64}$/);
});

test('tampered payload_json → verify returns valid:false (restored after)', async () => {
  const { rows } = await db.query(
    'SELECT ledger_seq, payload_json FROM ledger_event WHERE project_id = $1 ORDER BY ledger_seq LIMIT 1', [pid]);
  const original = rows[0].payload_json;
  await db.query('UPDATE ledger_event SET payload_json = $1 WHERE ledger_seq = $2',
    [original.replace('summary', 'tampered'), rows[0].ledger_seq]);
  try {
    const res = await get(`/api/v1/projects/${pid}/ledger/verify`);
    assert.equal(res.status, 200);
    assert.equal(res.body.valid, false);
  } finally {
    await db.query('UPDATE ledger_event SET payload_json = $1 WHERE ledger_seq = $2', [original, rows[0].ledger_seq]);
  }
  const restored = await get(`/api/v1/projects/${pid}/ledger/verify`);
  assert.equal(restored.body.valid, true);
});

test('ledger list: plain array by default, {items, next_cursor} when paginated', async () => {
  const plain = await get(`/api/v1/projects/${pid}/ledger`);
  assert.ok(Array.isArray(plain.body));
  const page = await get(`/api/v1/projects/${pid}/ledger?limit=50`);
  assert.equal(page.body.items.length, 50);
  assert.ok(page.body.next_cursor);
  const page2 = await get(`/api/v1/projects/${pid}/ledger?limit=50&cursor=${page.body.next_cursor}`);
  assert.ok(page2.body.items[0].ledger_seq > page.body.next_cursor);
});

test('design-points pagination works the same way', async () => {
  const page = await get(`/api/v1/projects/${pid}/design-points?limit=20`);
  assert.equal(page.body.items.length, 20);
  const page2 = await get(`/api/v1/projects/${pid}/design-points?limit=100&cursor=${page.body.next_cursor}`);
  assert.ok(page2.body.items.length > 0);
  assert.ok(page2.body.items[0].design_point_id > page.body.next_cursor);
  assert.equal(page2.body.next_cursor, null); // 61 points total, second page is the last
});
