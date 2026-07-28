'use strict';
/**
 * In-memory sliding-window rate limiter (no dependency).
 * rateLimit({ windowMs, max, message }) → Express middleware keyed by client IP.
 * Exceeding the budget yields 429 problem+json with a Retry-After header.
 */
const { problem } = require('../auth/middleware');

function rateLimit({ windowMs, max, message, keyOf }) {
  const hits = new Map(); // key -> [timestamps within window]
  // Periodically drop idle keys so the map doesn't grow unbounded.
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, stamps] of hits) {
      const live = stamps.filter((t) => t > cutoff);
      if (live.length) hits.set(ip, live);
      else hits.delete(ip);
    }
  }, windowMs);
  sweeper.unref();

  // Default key: the authenticated user when there is one, else the client IP.
  // Behind a load balancer every request shares the proxy's address, so an
  // IP-only key would put the whole customer base in one bucket (see the
  // 'trust proxy' setting in server.js, which makes req.ip meaningful).
  const key = keyOf || ((req) =>
    (req.user && `u:${req.user.user_id}`) || `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`);

  return (req, res, next) => {
    // Integration tests drive many requests as one user in a few seconds;
    // throughput limits are not what they are asserting. The limiter itself is
    // covered directly in test/ratelimit.test.js.
    if (process.env.RATE_LIMIT_DISABLED === 'true') return next();
    const now = Date.now();
    const cutoff = now - windowMs;
    const k = key(req);
    const stamps = (hits.get(k) || []).filter((t) => t > cutoff);
    if (stamps.length >= max) {
      res.set('Retry-After', String(Math.ceil((stamps[0] + windowMs - now) / 1000)));
      return problem(res, 429, 'Too Many Requests', message || 'Rate limit exceeded.');
    }
    stamps.push(now);
    hits.set(k, stamps);
    next();
  };
}

module.exports = { rateLimit };
