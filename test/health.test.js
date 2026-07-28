'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, reseed } = require('./helpers');

test.before(() => reseed());
test.after(() => db.close());

test('healthz → 200 unauthenticated', async () => {
  const res = await supertest(app).get('/healthz');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
  assert.equal(res.headers['set-cookie'], undefined);
});

test('readyz → 200 when the database is up', async () => {
  const res = await supertest(app).get('/readyz');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ready');
});

test('security headers + X-Request-Id are set', async () => {
  const res = await supertest(app).get('/healthz');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.ok(res.headers['x-request-id']);
});

test('unknown /api route → 404 problem+json', async () => {
  const res = await supertest(app).get('/api/v1/nope');
  assert.equal(res.status, 404);
  assert.match(res.headers['content-type'], /application\/problem\+json/);
});
