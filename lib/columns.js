'use strict';
/**
 * Column auto-detect for schedule imports (spec A2). Pure — no DB access.
 *
 * Header fuzzy match: normalize header text (lowercase, strip
 * non-alphanumerics) and compare against per-field synonym lists. An exact
 * synonym hit scores 0.95, a prefix/substring overlap scores 0.7, otherwise
 * no match. Each source header feeds at most one canonical field and each
 * field takes at most one header (highest confidence wins, ties go to the
 * leftmost column).
 */
const FIELDS = ['equipment', 'point_name', 'description', 'type', 'units', 'system', 'location'];

const SYNONYMS = {
  equipment: ['equiptag', 'tag', 'equipment', 'asset', 'ahu', 'device'],
  point_name: ['pointname', 'point', 'name', 'pointid', 'objectname'],
  description: ['description', 'desc', 'pointdescription'],
  type: ['type', 'pointtype', 'objecttype', 'datatype'],
  units: ['units', 'unit', 'engineeringunits', 'uom'],
  system: ['system', 'service'],
  location: ['location', 'areapath', 'locationpath', 'area'],
};

/** Normalize a header for matching: lowercase, alphanumerics only. */
function normalizeHeader(h) {
  return String(h == null ? '' : h).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Confidence that normalized header `norm` denotes `field`, or null. */
function scoreHeader(field, norm) {
  if (!norm) return null;
  for (const s of SYNONYMS[field]) {
    if (norm === s) return 0.95;
  }
  // Prefix/substring overlap ("equipmenttagname" ⊃ "equipment"). Require a
  // minimum length so one/two-letter headers don't fuzzy-match everything.
  if (norm.length >= 3) {
    for (const s of SYNONYMS[field]) {
      if (norm.includes(s) || s.includes(norm)) return 0.7;
    }
  }
  return null;
}

/**
 * detectMapping(headers) -> { field: { source_header, confidence } | null }.
 * Fields are resolved in canonical order; a header already claimed by an
 * earlier field is not reconsidered.
 */
function detectMapping(headers) {
  const list = (headers || []).map((h) => String(h));
  const used = new Set();
  const out = {};
  for (const field of FIELDS) {
    let best = null;
    for (const h of list) {
      if (used.has(h)) continue;
      const confidence = scoreHeader(field, normalizeHeader(h));
      if (confidence != null && (!best || confidence > best.confidence)) {
        best = { source_header: h, confidence };
      }
    }
    if (best) used.add(best.source_header);
    out[field] = best;
  }
  return out;
}

module.exports = { FIELDS, SYNONYMS, normalizeHeader, detectMapping };
