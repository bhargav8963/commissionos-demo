'use strict';
/**
 * Name/tag normalization for the matching engine (spec B1).
 * Pure functions — no DB access. The base abbreviation dictionary ships as
 * versioned repo data (engine/data/abbreviations.json); org overrides are
 * merged in by engine/index.js (org wins).
 */
const ABBREVIATIONS = require('./data/abbreviations.json');
const UNITS = require('./data/units.json');

const MAX_KEY_LEN = Math.max(...Object.keys(ABBREVIATIONS.map).map((k) => k.length));

/** Expand one uppercase token through the abbreviation dictionary. */
function expandToken(token, dict) {
  if (dict[token]) return dict[token].split(/\s+/);
  // Fully decomposable into >=2 dictionary keys (greedy longest match)?
  // e.g. CHWST -> CHW + ST, FANSS -> FAN + SS. Partial matches do NOT
  // expand (STATUS must not become ST + ATUS).
  const keys = [];
  let i = 0;
  while (i < token.length) {
    let hit = null;
    for (let len = Math.min(MAX_KEY_LEN, token.length - i); len >= 2; len--) {
      const sub = token.substr(i, len);
      if (dict[sub]) { hit = sub; break; }
    }
    if (!hit) return [token];
    keys.push(hit);
    i += hit.length;
  }
  if (keys.length < 2) return [token];
  return keys.flatMap((k) => dict[k].split(/\s+/));
}

/**
 * normalize(name, dict) -> token stream.
 * Uppercases, splits on any non-alphanumeric delimiter, splits letter/digit
 * run boundaries (CH01 -> CH 1), expands dictionary abbreviations, and
 * canonicalizes bare numbers ("01" -> "1").
 * dict defaults to the base dictionary map.
 */
function normalize(name, dict) {
  const map = dict || ABBREVIATIONS.map;
  const raw = String(name || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const out = [];
  for (const token of raw) {
    for (const run of token.match(/[A-Z]+|[0-9]+/g) || []) {
      if (/^\d+$/.test(run)) {
        out.push(String(parseInt(run, 10)));
        continue;
      }
      for (const part of expandToken(run, map)) {
        out.push(/^\d+$/.test(part) ? String(parseInt(part, 10)) : part);
      }
    }
  }
  return out;
}

/**
 * anchorEquipment(name) -> canonical equipment tag or null.
 * CH01 / CH_1 / CH-1 / CH 01 / CH.01 / Ch-1 -> CH-01;
 * CRAH2_01 / CRAH-2-01 -> CRAH-2-01; AHU-1A -> AHU-01A (A/B-side suffix kept).
 *
 * Separators are the spec's delimiter set (§9.2.1: `._-/ `). The final numeric
 * group is zero-padded to 2 digits.
 *
 * Building/floor prefixes are skipped: in `B1-AHU-01` the equipment is AHU-01,
 * not B-01. A candidate whose letter run is a single character is only used
 * when nothing better follows it, so genuine single-letter tags (`P-01`) still
 * anchor. Returns null when there is no plausible tag.
 */
const TAG_RE = /^([A-Za-z]+)[-_. ]?(\d+(?:[-_.]\d+)*)([A-Za-z])?/;

function anchorEquipment(name) {
  const s = String(name || '').trim();
  const parse = (str) => {
    const m = str.match(TAG_RE);
    if (!m) return null;
    // The tag must end at a word boundary (end of string or a delimiter).
    const rest = str.slice(m[0].length);
    if (rest && !/^[\s._\-/]/.test(rest)) return null;
    return { letters: m[1].toUpperCase(), nums: m[2], suffix: (m[3] || '').toUpperCase(), rest };
  };

  let pick = parse(s);
  if (!pick) return null;
  // Building/floor prefix (B1-, F2-): a short letters+digits token followed by
  // a real tag means the equipment is the *second* token — B1-AHU-01 is AHU-01,
  // not B-01. Only skipped when something tag-shaped actually follows, so a
  // genuine single-letter tag like P-01 still anchors to itself.
  if (pick.letters.length <= 2) {
    const next = parse(pick.rest.replace(/^[\s._\-/]+/, ''));
    if (next) pick = next;
  }
  const nums = pick.nums.split(/[-_.]/).map((n) => String(parseInt(n, 10)));
  nums[nums.length - 1] = nums[nums.length - 1].padStart(2, '0');
  return `${pick.letters}-${nums.join('-')}${pick.suffix}`;
}

/**
 * Anchor compatibility for candidate pruning: same numeric groups and the same
 * A/B-side suffix, with one letter group a prefix of the other (live "G-01"
 * matches design tag "GEN-01").
 *
 * This is deliberately loose, which is why engine/suggest.js tries an EXACT
 * anchor pool first and only falls back to this: on a project holding both
 * CH-01 (chiller) and CHWP-01 (its pump) the prefix rule alone would merge
 * their candidate pools.
 */
function anchorsMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const parse = (t) => {
    const m = t.match(/^([A-Z]+)-(\d+(?:-\d+)*)([A-Z])?$/);
    return m ? { letters: m[1], nums: m[2].split('-'), suffix: m[3] || '' } : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb || pa.nums.length !== pb.nums.length) return false;
  if (pa.suffix !== pb.suffix) return false;
  if (!pa.nums.every((n, i) => n === pb.nums[i])) return false;
  return pa.letters.startsWith(pb.letters) || pb.letters.startsWith(pa.letters);
}

// ---- units ----------------------------------------------------------------
const UNIT_INDEX = (() => {
  const idx = {};
  for (const [group, keys] of Object.entries(UNITS.groups)) {
    for (const k of keys) idx[k.toUpperCase()] = group;
  }
  return idx;
})();

/** normalizeUnit(u) -> canonical unit group name, or null when unknown. */
function normalizeUnit(u) {
  const key = String(u == null ? '' : u).trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(UNIT_INDEX, key) ? UNIT_INDEX[key] : null;
}

// Group pairs that are related rather than contradictory: a schedule writing
// '%' for a humidity point is a notation difference, not a unit mismatch, and
// must not trip the hard cap that exists to catch °F-vs-kW nonsense.
const COMPATIBLE = new Set(
  (UNITS.compatible || []).flatMap(([a, b]) => [`${a}|${b}`, `${b}|${a}`])
);

/** unitsRelated(groupA, groupB) -> true when the pair is compatible-but-not-equal. */
function unitsRelated(a, b) {
  return !!a && !!b && a !== b && COMPATIBLE.has(`${a}|${b}`);
}

module.exports = { normalize, anchorEquipment, anchorsMatch, normalizeUnit, unitsRelated, ABBREVIATIONS, UNITS };
