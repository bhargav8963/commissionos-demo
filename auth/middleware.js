'use strict';
/**
 * Auth + tenancy middleware and RFC 7807 problem+json error helpers.
 *
 * RBAC is deny-by-default: requirePerm(perm) rejects any permission not
 * declared in MATRIX (spec C2). Within project scope the authoritative role
 * is the project_member role (req.user.effectiveRole, set by requireProject),
 * not the user's home-org role (spec C3/C4).
 */
const { query } = require('../db');
const { COOKIE_NAME, getUserByToken, parseCookies } = require('./sessions');

/** spec C2 — action × role matrix. */
const MATRIX = {
  'dashboards.view': ['owner_viewer', 'technician', 'integrator', 'cx_manager'],
  'events.verify': ['technician', 'cx_manager'],
  'mappings.review': ['cx_manager'],
  'issues.transition': ['integrator', 'cx_manager'],
  'issues.close': ['cx_manager'],
  'imports.manage': ['cx_manager'],
  'gateways.manage': ['cx_manager'],
  'members.manage': ['cx_manager'],
};

/** Send an RFC 7807 problem+json error response. */
function problem(res, status, title, detail) {
  res
    .status(status)
    .set('Content-Type', 'application/problem+json')
    .json({ type: 'about:blank', title, status, detail });
}

function roleOf(user) {
  return (user && (user.effectiveRole || user.role)) || null;
}

function hasPerm(user, perm) {
  const roles = MATRIX[perm];
  if (!roles) return false; // deny-by-default: unknown permission fails closed
  return roles.includes(roleOf(user));
}

/** 401 unless a valid session cookie is present. Sets req.user. */
async function requireAuth(req, res, next) {
  try {
    const token = parseCookies(req)[COOKIE_NAME];
    const user = token ? await getUserByToken(token) : null;
    if (!user) {
      return problem(res, 401, 'Unauthorized', 'A valid session is required.');
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/** 403 unless the caller's (project-scoped) role holds the permission. */
function requirePerm(perm) {
  return (req, res, next) => {
    if (!hasPerm(req.user, perm)) {
      return problem(res, 403, 'Forbidden', `Permission '${perm}' is required.`);
    }
    next();
  };
}

/**
 * Project tenancy gate: loads the project and the caller's membership.
 * Non-members get 404 (not 403) so project existence never leaks (spec C4).
 * Sets req.project and req.user.effectiveRole.
 */
async function requireProject(req, res, next) {
  try {
    const pid = Number(req.params.projectId);
    if (!Number.isInteger(pid) || pid <= 0) {
      return problem(res, 404, 'Not Found', `Project ${req.params.projectId} not found.`);
    }
    const { rows } = await query(
      `SELECT p.project_id, p.name, p.site, p.org_id, pm.role AS member_role
       FROM project p
       JOIN project_member pm ON pm.project_id = p.project_id AND pm.user_id = $2
       WHERE p.project_id = $1`,
      [pid, req.user.user_id]
    );
    if (!rows.length) {
      return problem(res, 404, 'Not Found', `Project ${pid} not found.`);
    }
    req.project = rows[0];
    req.user.effectiveRole = rows[0].member_role;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { MATRIX, problem, hasPerm, requireAuth, requirePerm, requireProject };
