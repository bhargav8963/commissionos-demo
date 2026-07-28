'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid;
test.before(async () => {
  reseed();
  pid = await projectId();
});
test.after(() => db.close());

test('cross-project access → 404 (no existence leak), member of other org keeps access', async () => {
  // Second project in the same org that marcus is NOT a member of.
  const { rows } = await db.query(
    `INSERT INTO project (org_id, name, site)
     VALUES ((SELECT org_id FROM project WHERE project_id = $1), 'Secret Project', 'NOWHERE')
     RETURNING project_id`, [pid]);
  const otherPid = rows[0].project_id;

  const marcus = await login(USERS.marcus);
  const res = await supertest(app)
    .get(`/api/v1/projects/${otherPid}/dashboard`)
    .set('Cookie', `cos_session=${marcus}`);
  assert.equal(res.status, 404);
  assert.match(res.headers['content-type'], /application\/problem\+json/);

  // sam (Meridian org) is a member of project 1 → still gets it.
  const sam = await login(USERS.sam);
  const ok = await supertest(app)
    .get(`/api/v1/projects/${pid}/dashboard`)
    .set('Cookie', `cos_session=${sam}`);
  assert.equal(ok.status, 200);
  assert.ok(ok.body.counts.design_points > 0);

  // non-member also gets 404 on mutations
  const post = await supertest(app)
    .post(`/api/v1/projects/${otherPid}/mappings/1/approve`)
    .set('Cookie', `cos_session=${marcus}`)
    .send({});
  assert.equal(post.status, 404);
});
