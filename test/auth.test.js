'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

test.before(() => reseed());
test.after(() => db.close());

test('anon → 401 problem+json on any /api/v1 project endpoint', async () => {
  const pid = await projectId();
  const paths = [
    ['get', `/api/v1/projects/${pid}/dashboard`],
    ['get', `/api/v1/projects/${pid}/mappings`],
    ['get', `/api/v1/projects/${pid}/issues`],
    ['get', `/api/v1/projects/${pid}/ledger`],
    ['post', `/api/v1/projects/${pid}/issues/1/transition`],
    ['get', '/api/v1/me'],
  ];
  for (const [method, p] of paths) {
    const res = await require('supertest')(app)[method](p);
    assert.equal(res.status, 401, `${method} ${p}`);
    assert.match(res.headers['content-type'], /application\/problem\+json/);
    assert.equal(res.body.status, 401);
  }
});

test('bad login → 401 problem+json, no cookie', async () => {
  const res = await require('supertest')(app)
    .post('/api/v1/auth/login')
    .send({ email: USERS.priya, password: 'wrong' });
  assert.equal(res.status, 401);
  assert.match(res.headers['content-type'], /application\/problem\+json/);
  assert.equal(res.headers['set-cookie'], undefined);
});

test('good login → cookie + /me works', async () => {
  const cookie = await login(USERS.priya);
  assert.ok(cookie && cookie.length > 20);
  const res = await require('supertest')(app)
    .get('/api/v1/me')
    .set('Cookie', `cos_session=${cookie}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.user.email, USERS.priya);
  assert.equal(res.body.user.role, 'cx_manager');
  assert.equal(res.body.org.name, 'Vector Cx Group');
  assert.equal(res.body.projects.length, 1);
  assert.ok(res.body.projects[0].id);
  assert.equal(res.body.projects[0].role, 'cx_manager');
});

test('logout → 401 after', async () => {
  const cookie = await login(USERS.marcus);
  const out = await require('supertest')(app)
    .post('/api/v1/auth/logout')
    .set('Cookie', `cos_session=${cookie}`);
  assert.equal(out.status, 200);
  const res = await require('supertest')(app)
    .get('/api/v1/me')
    .set('Cookie', `cos_session=${cookie}`);
  assert.equal(res.status, 401);
});

test('orgs/:orgId/projects lists only projects the user belongs to', async () => {
  const pid = await projectId();
  const { rows } = await db.query('SELECT org_id FROM org WHERE name = $1', ['Vector Cx Group']);
  const cookie = await login(USERS.sam); // Meridian user, member of project 1
  const res = await require('supertest')(app)
    .get(`/api/v1/orgs/${rows[0].org_id}/projects`)
    .set('Cookie', `cos_session=${cookie}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((p) => p.id), [pid]);
  assert.equal(res.body[0].role, 'owner_viewer');
});
