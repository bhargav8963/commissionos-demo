'use strict';
/**
 * Shared test setup. MUST be required before anything that touches ./db —
 * it points DATABASE_URL at the test database first.
 *
 * Assumes `npm run migrate:test` has run (wired into `npm test`). Each test
 * file reseeds in a before() hook via `node seed.js --force` against the
 * test DB (~1s, reliable), and closes the pool in after().
 */
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  'postgres://commissionos:commissionos@localhost:5433/commissionos_test';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// Integration tests issue many requests as one user; the limiter is exercised
// directly in test/ratelimit.test.js instead.
process.env.RATE_LIMIT_DISABLED = 'true';

const { execSync } = require('child_process');
const path = require('path');
const supertest = require('supertest');

const { app } = require('../server');
const db = require('../db');

const USERS = {
  priya: 'priya@vectorcx.example', // cx_manager (Vector Cx Group)
  marcus: 'marcus@vectorcx.example', // technician (Vector Cx Group)
  dana: 'dana@integritycontrols.example', // integrator (Integrity Controls)
  sam: 'sam@meridian.example', // owner_viewer (Meridian)
};
const PASSWORD = 'demo1234';

/** Wipe + reseed the test database. Call from a before() hook. */
function reseed() {
  execSync(`node ${path.join(__dirname, '..', 'seed.js')} --force`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });
}

/** Log in a seeded user; returns the cos_session cookie value. */
async function login(email) {
  const res = await supertest(app)
    .post('/api/v1/auth/login')
    .send({ email, password: PASSWORD });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  const setCookie = res.headers['set-cookie'][0];
  return setCookie.split(';')[0].split('=')[1];
}

/** Supertest agent with the session cookie preset. */
function agentFor(cookie) {
  const agent = supertest.agent(app);
  if (cookie) agent.set('Cookie', `cos_session=${cookie}`);
  return agent;
}

/** The seeded demo project id (there is exactly one after seed). */
async function projectId() {
  const { rows } = await db.query('SELECT project_id FROM project ORDER BY project_id LIMIT 1');
  return rows[0].project_id;
}

module.exports = { app, db, USERS, PASSWORD, reseed, login, agentFor, projectId };
