'use strict';
/**
 * In-process gateway simulator: random-walk drift on all active live points,
 * persists last_value_json/last_seen, updates gateway heartbeat, emits ticks.
 * Postgres edition: each tick runs inside its own transaction.
 */
const { query, withTransaction } = require('./db');

const RANGES = {
  '°F': { lo: 44, hi: 72, step: 0.8 },
  '%RH': { lo: 30, hi: 60, step: 1.2 },
  'kW': { lo: 0, hi: 2000, step: 12 },
  'PSI': { lo: 40, hi: 90, step: 1.5 },
  '%': { lo: 0, hi: 100, step: 2 },
  'Hz': { lo: 30, hi: 60, step: 0.6 },
  'V': { lo: 200, hi: 285, step: 1.2 },
  'A': { lo: 0, hi: 400, step: 4 },
  'GPM': { lo: 300, hi: 1400, step: 15 },
  '': { lo: 0, hi: 1, step: 0 },
};
const BINARY_TYPES = new Set(['BI', 'BO']);

/**
 * Load the active live points, then tick every intervalMs.
 * Returns a Promise for { stop(), pointCount } once the initial load finishes.
 * onTick(tick) is invoked after each committed tick with
 * [{ live_point_id, value, quality, at }, ...].
 */
async function startSimulator(onTick, intervalMs = 1500, { projectId = null } = {}) {
  // This fixture must never run against a real deployment: it overwrites
  // live_point values with random walks, which would replace genuine BACnet
  // telemetry that technicians then hash-chain verifications against.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('The gateway simulator must not run with NODE_ENV=production.');
  }
  // Every row carries its project so ticks can be filtered per subscriber and
  // the heartbeat update can be scoped — it previously updated every gateway
  // row in the database with no WHERE clause.
  const { rows } = await query(
    `SELECT lp.live_point_id, lp.object_type, lp.normalized_units, lp.last_value_json,
            g.project_id, g.gateway_id
       FROM live_point lp
       JOIN live_device ld ON ld.live_device_id = lp.live_device_id
       JOIN gateway g ON g.gateway_id = ld.gateway_id
      WHERE lp.status = 'active' AND ($1::int IS NULL OR g.project_id = $1)`,
    [projectId]
  );
  const gatewayIds = [...new Set(rows.map((r) => r.gateway_id))];
  const points = rows.map((p) => {
    // last_value_json is JSONB → already parsed; tolerate TEXT just in case.
    const raw = p.last_value_json;
    const last = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
    const range = RANGES[p.normalized_units] || RANGES[''];
    const binary = BINARY_TYPES.has(p.object_type);
    let value = last && typeof last.value === 'number' ? last.value : binary ? 1 : (range.lo + range.hi) / 2;
    if (!binary) value = Math.min(range.hi, Math.max(range.lo, value));
    return { live_point_id: p.live_point_id, project_id: p.project_id, binary, range, value };
  });

  let stopped = false;
  const timer = setInterval(async () => {
    if (stopped) return;
    const at = new Date().toISOString();
    const tick = [];
    try {
      await withTransaction(async (client) => {
        for (const p of points) {
          const good = Math.random() < 0.97;
          const quality = good ? 'good' : 'stale';
          if (good) {
            if (p.binary) {
              if (Math.random() < 0.01) p.value = p.value === 1 ? 0 : 1; // rare state flip
            } else {
              const drift = (Math.random() - 0.5) * 2 * p.range.step;
              p.value = Math.min(p.range.hi, Math.max(p.range.lo, p.value + drift));
            }
          }
          const value = p.binary ? p.value : +p.value.toFixed(1);
          const payload = { value, quality, at };
          await client.query(
            'UPDATE live_point SET last_value_json = $1, last_seen = $2 WHERE live_point_id = $3',
            [payload, at, p.live_point_id]
          );
          tick.push({ live_point_id: p.live_point_id, project_id: p.project_id, value, quality, at });
        }
        await client.query(
          "UPDATE gateway SET last_heartbeat = $1, status = 'online' WHERE gateway_id = ANY($2)",
          [at, gatewayIds]
        );
      });
    } catch (err) {
      // Keep the loop alive; a failed tick just gets skipped.
      console.error('simulator tick failed:', err.message);
      return;
    }
    onTick(tick);
  }, intervalMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    pointCount: points.length,
  };
}

module.exports = { startSimulator };
