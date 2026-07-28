'use strict';
/**
 * Idempotency-Key support for POSTs (spec v2.1 §11.1: "Idempotency-Key honored
 * on all POSTs").
 *
 * A client may send `Idempotency-Key: <opaque>` on any POST. The first request
 * to use a key runs normally and its response (status + JSON body) is stored;
 * any replay of the same key by the same user returns that stored response
 * without re-running the handler, and is marked with `Idempotency-Replayed: true`.
 *
 * The key row is claimed with INSERT ... ON CONFLICT DO NOTHING *before* the
 * handler runs, so two concurrent replays cannot both execute: the loser sees
 * the claim and waits for the winner's stored response (409 while in flight,
 * which is retryable, rather than a duplicate write).
 *
 * This is a transport-level guard. Domain-level idempotency (verification
 * events keyed by client_event_uuid) remains authoritative for field sync,
 * where the key is generated offline and must survive across sessions.
 */
const { query } = require('../db');
const { problem } = require('../auth/middleware');

const MAX_KEY_LEN = 255;

function idempotency() {
  return async function idempotencyMiddleware(req, res, next) {
    const key = req.get('Idempotency-Key');
    if (req.method !== 'POST' || !key) return next();
    if (key.length > MAX_KEY_LEN) {
      return problem(res, 400, 'Bad Request', `Idempotency-Key must be at most ${MAX_KEY_LEN} characters.`);
    }
    if (!req.user) return next(); // unauthenticated POSTs (login) are not keyed

    const scope = `${req.method} ${req.baseUrl || ''}${req.path}`;
    try {
      const claim = await query(
        `INSERT INTO idempotency_key (key, user_id, method, path)
         VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING RETURNING key`,
        [key, req.user.user_id, req.method, scope]
      );

      if (!claim.rows.length) {
        const { rows } = await query(
          'SELECT user_id, path, status, response_json FROM idempotency_key WHERE key = $1',
          [key]
        );
        const prior = rows[0];
        // Same key, different caller or endpoint: refuse rather than leak.
        if (!prior || prior.user_id !== req.user.user_id || prior.path !== scope) {
          return problem(res, 409, 'Conflict', 'This Idempotency-Key was already used for a different request.');
        }
        if (prior.status == null) {
          return problem(res, 409, 'Conflict', 'A request with this Idempotency-Key is still in flight.');
        }
        res.set('Idempotency-Replayed', 'true');
        return res.status(prior.status).json(prior.response_json);
      }

      // Capture the response so a later replay can be answered from storage.
      const originalJson = res.json.bind(res);
      res.json = (body) => {
        query(
          'UPDATE idempotency_key SET status = $2, response_json = $3 WHERE key = $1',
          [key, res.statusCode, body === undefined ? null : body]
        ).catch(() => { /* replay cache is best-effort; never fail the response */ });
        return originalJson(body);
      };
      // A failed handler must not leave a permanent claim that blocks retries.
      res.on('finish', () => {
        if (res.statusCode >= 500) {
          query('DELETE FROM idempotency_key WHERE key = $1 AND status IS NULL', [key]).catch(() => {});
        }
      });
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { idempotency };
