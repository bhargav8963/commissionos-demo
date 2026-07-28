'use strict';
/**
 * Deterministic, explainable point-match scoring (spec §9.2 / B1).
 * Pure function — no DB access.
 *
 * Weighted blend:
 *   token-set Jaccard        0.40  (normalized token sets of name+description)
 *   Jaro-Winkler             0.20  (normalized concatenated names)
 *   unit compatibility       0.15  (1 same canonical group, 0 contradiction,
 *                                   0.5 either unknown/empty)
 *   object-type compatibility 0.15 (exact=1, analog-vs-binary=0,
 *                                   same-family cross=0.5)
 *   device-locality prior    0.10  (context.locality: 1 / 0.5 / 0)
 *
 * Hard caps: unit contradiction -> max 0.3; type contradiction -> max 0.4.
 */
const { normalize, normalizeUnit, unitsRelated, ABBREVIATIONS } = require('./normalize');
const { jaccard, jaroWinkler } = require('./similarity');

const W = { token: 0.4, jw: 0.2, unit: 0.15, type: 0.15, locality: 0.1 };
const UNIT_CAP = 0.3;
const TYPE_CAP = 0.4;

const ANALOG = new Set(['AI', 'AO', 'AV']);
const BINARY = new Set(['BI', 'BO', 'BV']);

/**
 * Unit compatibility: 1 same group, 0 contradiction, 0.5 unknown/empty or a
 * related pair (e.g. '%' vs '%RH' — a notation difference, not a mismatch;
 * see engine/data/units.json "compatible").
 */
function unitCompat(designUnits, liveUnits) {
  const a = String(designUnits == null ? '' : designUnits).trim();
  const b = String(liveUnits == null ? '' : liveUnits).trim();
  if (!a || !b) return 0.5;
  const ga = normalizeUnit(a);
  const gb = normalizeUnit(b);
  if (!ga || !gb) return 0.5;
  if (ga === gb) return 1;
  return unitsRelated(ga, gb) ? 0.5 : 0;
}

/** Object-type compatibility: exact=1, analog-vs-binary=0, same-family cross=0.5. */
function typeCompat(expectedType, objectType) {
  const d = String(expectedType || '').toUpperCase();
  const l = String(objectType || '').toUpperCase();
  if (!d || !l) return 0.5;
  if (d === l) return 1;
  const dAnalog = ANALOG.has(d);
  const lAnalog = ANALOG.has(l);
  const dBinary = BINARY.has(d);
  const lBinary = BINARY.has(l);
  if ((dAnalog && lBinary) || (dBinary && lAnalog)) return 0;
  if ((dAnalog && lAnalog) || (dBinary && lBinary)) return 0.5;
  return 0.5; // unknown type family on either side
}

/**
 * Precompute normalized forms once per point so scoring a design point
 * against N candidates is O(1) string work per pair (spec §9.4 perf target).
 */
function prepareDesignPoint(dp, dict) {
  const map = dict || ABBREVIATIONS.map;
  const nameTokens = normalize(dp.name, map);
  const descTokens = normalize(dp.description, map);
  return {
    ...dp,
    _tokens: new Set([...nameTokens, ...descTokens]),
    _concat: nameTokens.join(' '),
  };
}

function prepareLivePoint(lp, dict) {
  const map = dict || ABBREVIATIONS.map;
  const nameTokens = normalize(lp.raw_name, map);
  const descTokens = normalize(lp.raw_description, map);
  return {
    ...lp,
    _tokens: new Set([...nameTokens, ...descTokens]),
    _concat: nameTokens.join(' '),
  };
}

/**
 * score(designPoint, livePoint, context) ->
 *   { score, breakdown: { token_sim, jaro_winkler, unit_match, type_match,
 *                         device_locality, capped } }
 * Points may be raw rows or prepare*() output. context: { locality, dict }.
 */
function score(designPoint, livePoint, context) {
  const ctx = context || {};
  const map = ctx.dict || ABBREVIATIONS.map;
  const d = designPoint._tokens ? designPoint : prepareDesignPoint(designPoint, map);
  const l = livePoint._tokens ? livePoint : prepareLivePoint(livePoint, map);

  const token_sim = jaccard(d._tokens, l._tokens);
  const jaro_winkler = jaroWinkler(d._concat, l._concat);
  const unit_match = unitCompat(d.expected_units, l.normalized_units);
  const type_match = typeCompat(d.expected_type, l.object_type);
  const device_locality = ctx.locality == null ? 0 : ctx.locality;

  let s =
    W.token * token_sim +
    W.jw * jaro_winkler +
    W.unit * unit_match +
    W.type * type_match +
    W.locality * device_locality;

  let capped = false;
  if (unit_match === 0 && s > UNIT_CAP) { s = UNIT_CAP; capped = true; }
  if (type_match === 0 && s > TYPE_CAP) { s = TYPE_CAP; capped = true; }

  return {
    score: +s.toFixed(4),
    breakdown: {
      token_sim: +token_sim.toFixed(4),
      jaro_winkler: +jaro_winkler.toFixed(4),
      unit_match,
      type_match,
      device_locality,
      capped,
    },
  };
}

module.exports = { score, unitCompat, typeCompat, prepareDesignPoint, prepareLivePoint, W, UNIT_CAP, TYPE_CAP };
