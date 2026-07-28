'use strict';
/**
 * Auth + identity routes: login, logout, /me, org project listing.
 */
const express = require('express');
const { query } = require('../db');
const { hashPassword, verifyPassword } = require('./passwords');
const {
  COOKIE_NAME,
  createSession,
  destroySession,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
} = require('./sessions');
const { problem, requireAuth } = require('./middleware');
const { rateLimit } = require('../lib/ratelimit');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: 'Too many login attempts. Try again later.',
});

// Per-account throttle: an IP limit alone does nothing against credential
// stuffing spread across a botnet at one named account.
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

// A real hash to verify against when the email is unknown, so an unknown
// account costs the same scrypt work as a known one. Without this, "unknown
// email" returns in microseconds and "known email, wrong password" takes the
// full cost — a timing oracle that enumerates the customer's staff roster.
let dummyHashPromise = null;
const dummyHash = () => {
  if (!dummyHashPromise) dummyHashPromise = hashPassword(require('crypto').randomBytes(32).toString('hex'));
  return dummyHashPromise;
};

function publicUser(u) {
  return { user_id: u.user_id, full_name: u.full_name, email: u.email, role: u.role, org_id: u.org_id };
}

// POST /api/v1/auth/login {email, password} → sets session cookie, returns user
router.post('/auth/login', loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return problem(res, 400, 'Bad Request', 'email and password are required.');
    }
    const { rows } = await query(
      `SELECT user_id, org_id, email, password_hash, full_name, role, failed_login_count, locked_until
         FROM app_user WHERE email = $1`,
      [String(email).toLowerCase()]
    );
    const user = rows[0];

    const locked = user && user.locked_until && new Date(user.locked_until).getTime() > Date.now();
    // Always run a full scrypt, even for unknown accounts and locked ones.
    const ok = await verifyPassword(String(password), user ? user.password_hash : await dummyHash());

    if (locked) {
      return problem(res, 429, 'Too Many Requests', 'Account temporarily locked after repeated failed sign-ins.');
    }
    if (!user || !ok) {
      if (user) {
        const failed = (user.failed_login_count || 0) + 1;
        await query(
          `UPDATE app_user SET failed_login_count = $2::int,
                  locked_until = CASE WHEN $2::int >= $3::int
                                      THEN now() + make_interval(secs => $4::float8)
                                      ELSE locked_until END
            WHERE user_id = $1`,
          [user.user_id, failed, MAX_FAILED_LOGINS, LOCKOUT_MS / 1000]
        );
      }
      return problem(res, 401, 'Unauthorized', 'Invalid email or password.');
    }

    if (user.failed_login_count || user.locked_until) {
      await query('UPDATE app_user SET failed_login_count = 0, locked_until = NULL WHERE user_id = $1', [user.user_id]);
    }
    const token = await createSession(user.user_id);
    res.set('Set-Cookie', sessionCookie(token));
    res.json({ user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/logout → destroys the session (if any), clears the cookie
router.post('/auth/logout', async (req, res, next) => {
  try {
    await destroySession(parseCookies(req)[COOKIE_NAME]);
    res.set('Set-Cookie', clearSessionCookie());
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/me → user + org + projects the user is a member of
router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const { rows: projects } = await query(
      `SELECT p.project_id AS id, p.name, p.site, pm.role
       FROM project_member pm JOIN project p ON p.project_id = pm.project_id
       WHERE pm.user_id = $1 ORDER BY p.project_id`,
      [req.user.user_id]
    );
    res.json({
      user: publicUser(req.user),
      org: { org_id: req.user.org_id, name: req.user.org_name },
      projects,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/orgs/:orgId/projects → projects in the org visible to the caller
router.get('/orgs/:orgId/projects', requireAuth, async (req, res, next) => {
  try {
    const orgId = Number(req.params.orgId);
    if (!Number.isInteger(orgId) || orgId <= 0) {
      return problem(res, 400, 'Bad Request', 'orgId must be a positive integer.');
    }
    const { rows } = await query(
      `SELECT p.project_id AS id, p.name, p.site, pm.role
       FROM project p
       JOIN project_member pm ON pm.project_id = p.project_id AND pm.user_id = $2
       WHERE p.org_id = $1 ORDER BY p.project_id`,
      [orgId, req.user.user_id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
