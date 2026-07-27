'use strict';
/**
 * In-process gateway simulator: random-walk drift on all active live points,
 * persists last_value_json/last_seen, updates gateway heartbeat, emits ticks.
 */
const { db } = require('./db');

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

function startSimulator(onTick, intervalMs = 1500) {
  const points = db
    .prepare(
      `SELECT lp.live_point_id, lp.object_type, lp.normalized_units, lp.last_value_json
       FROM live_point lp WHERE lp.status = 'active'`
    )
    .all()
    .map((p) => {
      const last = p.last_value_json ? JSON.parse(p.last_value_json) : null;
      const range = RANGES[p.normalized_units] || RANGES[''];
      const binary = BINARY_TYPES.has(p.object_type);
      let value = last && typeof last.value === 'number' ? last.value : binary ? 1 : (range.lo + range.hi) / 2;
      if (!binary) value = Math.min(range.hi, Math.max(range.lo, value));
      return { live_point_id: p.live_point_id, binary, range, value };
    });

  const updateStmt = db.prepare('UPDATE live_point SET last_value_json = ?, last_seen = ? WHERE live_point_id = ?');
  const hbStmt = db.prepare("UPDATE gateway SET last_heartbeat = ?, status = 'online'");

  const timer = setInterval(() => {
    const at = new Date().toISOString();
    const tick = [];
    const batch = db.transaction(() => {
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
        const payload = JSON.stringify({ value, quality, at });
        updateStmt.run(payload, at, p.live_point_id);
        tick.push({ live_point_id: p.live_point_id, value, quality, at });
      }
      hbStmt.run(at);
    });
    batch();
    onTick(tick);
  }, intervalMs);

  return { stop: () => clearInterval(timer), pointCount: points.length };
}

module.exports = { startSimulator };
