'use strict';
/**
 * Matching engine public surface (spec Workstream B).
 * Pure scoring lives in normalize/similarity/score/assign (no DB access);
 * the DB-touching wrapper is engine/suggest.js.
 */
const { normalize, anchorEquipment, anchorsMatch, normalizeUnit, ABBREVIATIONS, UNITS } = require('./normalize');
const { jaccard, jaro, jaroWinkler } = require('./similarity');
const { score, unitCompat, typeCompat, prepareDesignPoint, prepareLivePoint } = require('./score');
const { assign } = require('./assign');

const ENGINE_VERSION = 'engine:v1.0';

/** Base dictionary ({version, map}) as shipped in repo data. */
function baseDictionary() {
  return { version: ABBREVIATIONS.version, map: { ...ABBREVIATIONS.map } };
}

/**
 * Base dictionary + org overrides merged (org wins). client is a pg
 * transaction client; orgId from the project row. Without client/orgId this
 * returns the base dictionary.
 */
async function loadDictionary(client, orgId) {
  const dict = baseDictionary();
  if (client && orgId) {
    const { rows } = await client.query(
      'SELECT abbrev, expansion FROM org_abbreviation WHERE org_id = $1',
      [orgId]
    );
    for (const r of rows) {
      dict.map[String(r.abbrev).toUpperCase()] = String(r.expansion).toUpperCase();
    }
  }
  return dict;
}

module.exports = {
  ENGINE_VERSION,
  normalize,
  anchorEquipment,
  anchorsMatch,
  normalizeUnit,
  jaccard,
  jaro,
  jaroWinkler,
  score,
  unitCompat,
  typeCompat,
  prepareDesignPoint,
  prepareLivePoint,
  assign,
  baseDictionary,
  loadDictionary,
  ABBREVIATIONS,
  UNITS,
};
