'use strict';
/**
 * CommissionOS production-shaped v1 API (M0 substrate).
 *
 * Assembly only: security headers, request logging, auth/RBAC/tenancy wiring,
 * health endpoints, static + SPA fallback, WebSocket /ws/live, simulator.
 * Routes live in auth/routes.js (auth + identity) and routes/project.js
 * (everything under /api/v1/projects/:projectId).
 *
 * Exports { app, server } without listening so tests can import the app;
 * the simulator and the listener only start when run directly.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const { query } = require('./db');
const log = require('./lib/log');
const authRoutes = require('./auth/routes');
const projectRouter = require('./routes/project');
const importsRouter = require('./routes/imports');
const { problem, requireAuth, requireProject } = require('./auth/middleware');
const { COOKIE_NAME, getUserByToken, parseCookies, purgeExpiredSessions } = require('./auth/sessions');
const { idempotency } = require('./lib/idempotency');

const PORT = process.env.PORT || 4173;
const PUBLIC_DIR = path.join(__dirname, 'public');

const app = express();
app.disable('x-powered-by');

// Behind a load balancer req.ip is the proxy's address unless we say how many
// hops to trust — without this every user shares one rate-limit bucket.
// TRUST_PROXY is the hop count (or 'false' when the app is directly exposed).
const trustProxy = process.env.TRUST_PROXY === undefined ? 0 : Number(process.env.TRUST_PROXY);
app.set('trust proxy', Number.isFinite(trustProxy) ? trustProxy : 0);

// ---------------------------------------------------------------- security headers
// Helmet-class headers, hand-rolled (no new deps). CSP allows self + Google
// Fonts; style-src needs 'unsafe-inline' for the inline <style> in index.html,
// script-src needs it for the inline onclick handlers used across the mock
// markup (vanilla JS, no build step).
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  if (process.env.NODE_ENV === 'production') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.set(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self' ws: wss:",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  next();
});

// ---------------------------------------------------------------- request logging
// One JSON line per request, pino-style shape, with a request id echoed back
// in the X-Request-Id response header.
app.use((req, res, next) => {
  const id = crypto.randomUUID();
  req.id = id;
  res.set('X-Request-Id', id);
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    log.info({
      msg: 'request',
      request_id: id,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      duration_ms: Number(process.hrtime.bigint() - start) / 1e6,
      ip: req.ip,
    });
  });
  next();
});

app.use(express.json({ limit: '1mb' }));

// ---------------------------------------------------------------- health (H3)
app.get('/healthz', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/readyz', async (req, res) => {
  try {
    await query('SELECT 1');
    res.json({ status: 'ready' });
  } catch (err) {
    problem(res, 503, 'Service Unavailable', 'Database is not reachable.');
  }
});

// ---------------------------------------------------------------- CSRF
// Session auth rides on a cookie. SameSite=Lax blocks the cross-site POSTs
// that matter, but it is a single control: a same-origin check gives the
// multipart upload route (a CORS-simple request) a second layer.
app.use('/api/v1', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.get('Origin');
  if (!origin) return next(); // non-browser clients send no Origin
  const host = req.get('Host');
  let originHost;
  try { originHost = new URL(origin).host; } catch { originHost = null; }
  if (originHost && host && originHost === host) return next();
  const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (allowed.includes(origin)) return next();
  return problem(res, 403, 'Forbidden', 'Cross-origin request rejected.');
});

// ---------------------------------------------------------------- API v1
app.use('/api/v1', authRoutes);
app.use('/api/v1/projects/:projectId', requireAuth, requireProject, idempotency(), projectRouter);
app.use('/api/v1/projects/:projectId', requireAuth, requireProject, idempotency(), importsRouter);

// Unknown API routes → 404 problem+json (never the SPA fallback).
app.use('/api', (req, res) => {
  problem(res, 404, 'Not Found', `${req.method} ${req.originalUrl} does not exist.`);
});

// ---------------------------------------------------------------- static + SPA
app.use(express.static(PUBLIC_DIR));
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const index = path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(index)) return res.sendFile(index);
  res.status(200).send('CommissionOS API is running. Frontend (public/index.html) not yet built.');
});

// ---------------------------------------------------------------- errors
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return problem(res, 400, 'Bad Request', 'Request body is not valid JSON.');
  }
  if (err && err.type === 'entity.too.large') {
    return problem(res, 413, 'Payload Too Large', 'Request body exceeds the 1mb limit.');
  }
  log.error({ msg: 'unhandled error', request_id: req.id, error: String(err && err.stack || err) });
  problem(res, 500, 'Internal Server Error', 'An unexpected error occurred.');
});

// ---------------------------------------------------------------- http + ws
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

// WS upgrades require a valid session cookie; anonymous upgrades get 401.
// Authentication alone is not enough: the socket is also bound to the projects
// the user is a member of, so a tick never crosses a tenant boundary the way
// the REST layer is careful to prevent.
server.on('upgrade', (req, socket, head) => {
  if (!req.url || !req.url.startsWith('/ws/live')) {
    socket.destroy();
    return;
  }
  getUserByToken(parseCookies(req)[COOKIE_NAME])
    .then(async (user) => {
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const { rows } = await query('SELECT project_id FROM project_member WHERE user_id = $1', [user.user_id]);
      const projectIds = new Set(rows.map((r) => r.project_id));
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.projectIds = projectIds;
        wss.emit('connection', ws, req);
      });
    })
    .catch(() => socket.destroy());
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', message: 'CommissionOS live feed' }));
});

/**
 * Fan a tick out to subscribers, filtered per socket to the projects that
 * socket's user belongs to. Ticks carry project_id (see simulator.js).
 */
function broadcast(tick) {
  const items = Array.isArray(tick) ? tick : [tick];
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    const allowed = client.projectIds
      ? items.filter((t) => t.project_id == null || client.projectIds.has(t.project_id))
      : [];
    if (allowed.length) client.send(JSON.stringify(allowed));
  }
}

// ---------------------------------------------------------------- startup
async function main() {
  // Seed the dev fixture only outside production (spec §7); a missing schema
  // means migrations were not run — say so plainly and stop.
  if (process.env.NODE_ENV !== 'production') {
    try {
      const { seedIfEmpty } = require('./seed');
      await seedIfEmpty();
    } catch (err) {
      log.error({
        msg: 'database not ready — run `npm run migrate` first',
        error: String(err && err.message || err),
      });
      process.exit(1);
    }
  }

  // Expired session rows are deleted periodically; without this the table only
  // ever grows and bulk revocation has nothing to scan efficiently.
  const sessionSweeper = setInterval(() => {
    purgeExpiredSessions().catch((err) =>
      log.error({ msg: 'session purge failed', error: String(err && err.message || err) }));
  }, 60 * 60 * 1000);
  sessionSweeper.unref();

  // Dev fixture only — startSimulator itself refuses to run in production.
  let sim = null;
  if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'production') {
    const { startSimulator } = require('./simulator');
    sim = await startSimulator(broadcast);
  }

  server.listen(PORT, () => {
    log.info({
      msg: 'listening',
      port: Number(PORT),
      live_points: sim ? sim.pointCount : 0,
    });
  });
}

if (require.main === module) {
  main().catch((err) => {
    log.error({ msg: 'startup failed', error: String(err && err.stack || err) });
    process.exit(1);
  });
}

module.exports = { app, server };
