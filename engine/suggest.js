'use strict';
/**
 * DB-touching wrapper around the pure matching engine (spec B2).
 * suggestForProject(client, projectId, { scope }) runs inside the caller's
 * transaction: it re-scores 'unmapped' and previously engine-'suggested'
 * mappings ONLY (proposed/verified/failed are never touched), writes
 * state='suggested' rows with confidence + score_breakdown_json, and appends
 * one 'mappings_suggested' ledger event per run on the same client.
 */
const {
  ENGINE_VERSION,
  anchorEquipment,
  anchorsMatch,
  loadDictionary,
  prepareDesignPoint,
  prepareLivePoint,
  score,
  assign,
} = require('./index');
const { appendLedger } = require('../ledger');

const CONFIRMED_STATES = ['proposed', 'verified'];
const LOCKED_STATES = ['proposed', 'verified', 'failed'];

/**
 * Build per-equipment device stats from mapping entries.
 * entries: [{ key, device, confirmed }]. A device is "hot" for an equipment
 * when >=3 confirmed (proposed/verified) sibling mappings sit on it — that
 * activates the locality prior (spec B1).
 */
function buildDeviceStats(entries) {
  const stats = new Map(); // key -> { confirmed: Map(device->count), any: Set(device) }
  const get = (k) => {
    if (!stats.has(k)) stats.set(k, { confirmed: new Map(), any: new Set() });
    return stats.get(k);
  };
  for (const e of entries) {
    const s = get(e.key);
    s.any.add(e.device);
    if (e.confirmed) s.confirmed.set(e.device, (s.confirmed.get(e.device) || 0) + 1);
  }
  const out = new Map();
  for (const [k, s] of stats) {
    const hot = new Set([...s.confirmed.entries()].filter(([, c]) => c >= 3).map(([d]) => d));
    out.set(k, { hot, any: s.any });
  }
  return out;
}

function localityOf(stats, key, device) {
  const s = stats.get(key);
  if (!s) return 0;
  if (s.hot.has(device)) return 1;
  if (s.any.has(device)) return 0.5;
  return 0;
}

/**
 * Minimum score for a suggestion to be written. Below this the point is left
 * unmapped: a wrong suggestion is worse than none — it costs the CxM a review,
 * and greedy assignment lets it consume a live point a correct match needed.
 */
const MIN_SCORE = 0.35;

/**
 * Pure match run over prepared inputs (shared with engine/bench/run.js).
 * designPoints: rows with design_point_id/name/description/expected_type/
 *   expected_units + a key (equipment tag) via keyOf.
 * livePoints: live_point_id/live_device_id/object_type/raw_name/
 *   raw_description/normalized_units.
 * dict: the abbreviation MAP (token -> expansion), i.e. loadDictionary().map.
 *
 * Candidate pruning is two-tier (spec B1.2): points anchored to exactly the
 * same equipment tag first, then — only when that pool is empty — anchors that
 * are merely compatible (GEN-01 ~ G-01). There is no whole-inventory fallback:
 * scoring a design point against every live point in the project is what
 * produced confident-looking matches on unrelated equipment.
 */
function runMatch({ designPoints, livePoints, dict, stats, keyOf, minScore = MIN_SCORE }) {
  const key = keyOf || ((dp) => dp.equipment_tag);
  const deviceStats = stats || new Map();
  const live = livePoints.map((lp) => ({
    p: prepareLivePoint(lp, dict),
    anchor: anchorEquipment(lp.raw_name),
  }));

  const pairs = [];
  const candidatesByDesign = new Map();
  for (const dp of designPoints) {
    const prep = prepareDesignPoint(dp, dict);
    const dAnchor = anchorEquipment(key(dp));
    let pool = dAnchor ? live.filter((c) => c.anchor === dAnchor) : [];
    if (!pool.length && dAnchor) pool = live.filter((c) => anchorsMatch(c.anchor, dAnchor));
    if (!pool.length) {
      candidatesByDesign.set(dp.design_point_id, []);
      continue;
    }
    const scored = pool.map((c) => {
      const r = score(prep, c.p, { dict, locality: localityOf(deviceStats, key(dp), c.p.live_device_id) });
      return {
        design_point_id: dp.design_point_id,
        live_point_id: c.p.live_point_id,
        raw_name: c.p.raw_name,
        score: r.score,
        breakdown: r.breakdown,
      };
    });
    scored.sort((a, b) => b.score - a.score || a.live_point_id - b.live_point_id);
    candidatesByDesign.set(dp.design_point_id, scored.slice(0, 3));
    pairs.push(...scored.filter((s) => s.score >= minScore));
  }
  return { assignments: assign(pairs), candidatesByDesign };
}

/**
 * Re-score a project's unmapped/suggested mappings and persist suggestions.
 * scope: optional { equipment_id }. Returns { scored, suggested }.
 */
async function suggestForProject(client, projectId, { scope } = {}) {
  const equipmentId = scope && scope.equipment_id != null ? Number(scope.equipment_id) : null;

  const { rows: proj } = await client.query('SELECT org_id FROM project WHERE project_id = $1', [projectId]);
  if (!proj.length) throw new Error(`project ${projectId} not found`);
  const dict = await loadDictionary(client, proj[0].org_id);

  const params = [projectId];
  let dpSql = `
    SELECT m.mapping_id, dp.design_point_id, dp.name, dp.description,
           dp.expected_type, dp.expected_units, e.tag AS equipment_tag
    FROM mapping m
    JOIN design_point dp ON dp.design_point_id = m.design_point_id
    JOIN equipment e ON e.equipment_id = dp.equipment_id
    WHERE m.project_id = $1 AND m.state IN ('unmapped', 'suggested')`;
  if (equipmentId) {
    params.push(equipmentId);
    dpSql += ` AND e.equipment_id = $${params.length}`;
  }
  const designRows = (await client.query(dpSql, params)).rows;

  const liveRows = (await client.query(
    `SELECT lp.live_point_id, lp.live_device_id, lp.object_type, lp.raw_name,
            lp.raw_description, lp.normalized_units
     FROM live_point lp
     JOIN live_device ld ON ld.live_device_id = lp.live_device_id
     JOIN gateway g ON g.gateway_id = ld.gateway_id
     WHERE g.project_id = $1 AND lp.status = 'active'
       AND lp.live_point_id NOT IN (
         SELECT live_point_id FROM mapping
         WHERE project_id = $1 AND live_point_id IS NOT NULL AND state IN ('proposed', 'verified', 'failed'))`,
    [projectId]
  )).rows;

  // Sibling device stats come ONLY from locked mappings (proposed/verified/
  // failed) so re-scoring is idempotent — a run's own tentative suggestions
  // must never feed back into its locality evidence.
  const statRows = (await client.query(
    `SELECT e.tag AS key, lp.live_device_id AS device,
            (m.state IN ('proposed', 'verified')) AS confirmed
     FROM mapping m
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     JOIN equipment e ON e.equipment_id = dp.equipment_id
     JOIN live_point lp ON lp.live_point_id = m.live_point_id
     WHERE m.project_id = $1 AND m.live_point_id IS NOT NULL
       AND m.state IN ('proposed', 'verified', 'failed')`,
    [projectId]
  )).rows;
  const stats = buildDeviceStats(statRows);

  const { assignments, candidatesByDesign } = runMatch({
    designPoints: designRows,
    livePoints: liveRows,
    // normalize() expects the abbreviation MAP, not the {version, map} wrapper.
    // Passing the wrapper made every dictionary lookup miss, so no abbreviation
    // ever expanded in the shipped path (the bench passed .map and could not
    // see it). Covered by test/engine.test.js "loadDictionary → normalize".
    dict: dict.map,
    stats,
  });

  const mappingIdByDesign = new Map(designRows.map((r) => [r.design_point_id, r.mapping_id]));
  for (const a of assignments) {
    const candidates = (candidatesByDesign.get(a.design_point_id) || []).map((c) => ({
      live_point_id: c.live_point_id,
      raw_name: c.raw_name,
      confidence: c.score,
    }));
    // The stored top-3 must include the actual winner: greedy one-to-one can
    // consume all of a design point's top-3 for better-scoring siblings, in
    // which case the winner replaces the lowest shown candidate.
    if (!candidates.some((c) => c.live_point_id === a.live_point_id)) {
      const winner = { live_point_id: a.live_point_id, raw_name: a.raw_name, confidence: a.score };
      if (candidates.length) candidates[candidates.length - 1] = winner;
      else candidates.push(winner);
      candidates.sort((x, y) => y.confidence - x.confidence);
    }
    const breakdown = { ...a.breakdown, candidates };
    await client.query(
      `UPDATE mapping
       SET state = 'suggested', live_point_id = $1, confidence = $2,
           score_breakdown_json = $3, suggested_by = $4
       WHERE mapping_id = $5`,
      [a.live_point_id, a.score, breakdown, ENGINE_VERSION, mappingIdByDesign.get(a.design_point_id)]
    );
  }

  // Re-scored mappings that got no assignment this run (their same-equipment
  // candidate pool is exhausted) go back to 'unmapped' — a stale engine
  // suggestion must never survive a re-score (spec B2 idempotency).
  const assignedDesigns = new Set(assignments.map((a) => a.design_point_id));
  for (const r of designRows) {
    if (assignedDesigns.has(r.design_point_id)) continue;
    await client.query(
      `UPDATE mapping
       SET state = 'unmapped', live_point_id = NULL, confidence = NULL,
           score_breakdown_json = NULL, suggested_by = NULL
       WHERE mapping_id = $1`,
      [r.mapping_id]
    );
  }

  await appendLedger(
    client,
    projectId,
    'mappings_suggested',
    { count: assignments.length, scope: equipmentId ? { equipment_id: equipmentId } : null },
    `Engine suggested ${assignments.length} mapping${assignments.length === 1 ? '' : 's'}`
  );

  return { scored: designRows.length, suggested: assignments.length };
}

module.exports = { suggestForProject, runMatch, buildDeviceStats, localityOf, MIN_SCORE, CONFIRMED_STATES, LOCKED_STATES };
