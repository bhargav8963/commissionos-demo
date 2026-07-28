'use strict';
/**
 * Greedy one-to-one assignment (spec B1).
 * Input: scored candidate pairs [{ design_point_id, live_point_id, score, breakdown }].
 * Sorted by descending score; the highest unconsumed pair wins, both sides
 * are consumed, and iteration continues. Returns the winning pairs in
 * descending-score order.
 */
function assign(pairs) {
  const sorted = [...pairs].sort(
    (a, b) => b.score - a.score || a.design_point_id - b.design_point_id || a.live_point_id - b.live_point_id
  );
  const usedDesign = new Set();
  const usedLive = new Set();
  const out = [];
  for (const p of sorted) {
    if (usedDesign.has(p.design_point_id) || usedLive.has(p.live_point_id)) continue;
    usedDesign.add(p.design_point_id);
    usedLive.add(p.live_point_id);
    out.push(p);
  }
  return out;
}

module.exports = { assign };
