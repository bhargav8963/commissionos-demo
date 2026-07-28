'use strict';
/**
 * Session management (opaque tokens in the `session` table, httpOnly cookie).
 * Token: 32 random bytes, hex-encoded. Expiry: 7 days, rolling not required.
 */
const crypto = require('crypto');
const { query } = require('../db');

const COOKIE_NAME = 'cos_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

/** Create a session row for userId, return the bearer token. */
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await query('INSERT INTO session (token, user_id, expires_at) VALUES ($1, $2, $3)', [
    token,
    userId,
    expiresAt,
  ]);
  return token;
}

/**
 * Resolve a token to the owning user (joined with org). Returns null when the
 * token is unknown or expired.
 */
async function getUserByToken(token) {
  if (!token) return null;
  const { rows } = await query(
    `SELECT u.user_id, u.full_name, u.email, u.role, u.org_id, o.name AS org_name, s.expires_at
     FROM session s
     JOIN app_user u ON u.user_id = s.user_id
     JOIN org o ON o.org_id = u.org_id
     WHERE s.token = $1 AND s.expires_at > now()`,
    [token]
  );
  if (!rows.length) return null;
  const row = rows[0];
  return {
    user_id: row.user_id,
    full_name: row.full_name,
    email: row.email,
    role: row.role,
    org_id: row.org_id,
    org_name: row.org_name,
  };
}

/** Delete a session row (logout). Unknown tokens are a no-op. */
async function destroySession(token) {
  if (!token) return;
  await query('DELETE FROM session WHERE token = $1', [token]);
}

/** Revoke every session for a user (password change, incident response). */
async function destroyUserSessions(userId) {
  await query('DELETE FROM session WHERE user_id = $1', [userId]);
}

/** Delete expired rows; without this the session table only ever grows. */
async function purgeExpiredSessions() {
  const { rowCount } = await query('DELETE FROM session WHERE expires_at <= now()');
  return rowCount;
}

// ---------------------------------------------------------------- cookies
/** Tiny cookie parser (no dependency). Returns {name: value}. */
function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/**
 * Secure is the default and must be opted *out* of, not into: the old
 * NODE_ENV === 'production' test silently shipped 7-day session cookies in
 * cleartext from any staging or preview deployment. COOKIE_INSECURE=true is
 * the explicit escape hatch for plain-HTTP local development.
 */
const insecureCookies = () =>
  process.env.COOKIE_INSECURE === 'true' ||
  (process.env.NODE_ENV !== 'production' && process.env.COOKIE_INSECURE !== 'false');

function cookieParts(value, maxAge) {
  const parts = [`${COOKIE_NAME}=${value}`, 'HttpOnly', 'Path=/', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (!insecureCookies()) parts.push('Secure');
  return parts.join('; ');
}

/** Set-Cookie header value for a fresh session. */
function sessionCookie(token) {
  return cookieParts(token, Math.floor(SESSION_TTL_MS / 1000));
}

/** Set-Cookie header value that clears the session cookie. */
function clearSessionCookie() {
  return cookieParts('', 0);
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_MS,
  createSession,
  getUserByToken,
  destroySession,
  destroyUserSessions,
  purgeExpiredSessions,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
};
