'use strict';
/**
 * String similarity primitives for the matching engine (spec B1).
 * Implemented from scratch — no dependencies.
 */

/** Token-set Jaccard: |A ∩ B| / |A ∪ B|. Two empty sets -> 1; one empty -> 0. */
function jaccard(setA, setB) {
  const a = setA instanceof Set ? setA : new Set(setA);
  const b = setB instanceof Set ? setB : new Set(setB);
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 1 : inter / union;
}

/** Jaro similarity. */
function jaro(s1, s2) {
  if (s1 === s2) return 1;
  const len1 = s1.length;
  const len2 = s2.length;
  if (!len1 || !len2) return 0;
  const window = Math.max(Math.floor(Math.max(len1, len2) / 2) - 1, 0);
  const match1 = new Array(len1).fill(false);
  const match2 = new Array(len2).fill(false);
  let matches = 0;
  for (let i = 0; i < len1; i++) {
    const lo = Math.max(0, i - window);
    const hi = Math.min(len2, i + window + 1);
    for (let j = lo; j < hi; j++) {
      if (!match2[j] && s1[i] === s2[j]) {
        match1[i] = true;
        match2[j] = true;
        matches++;
        break;
      }
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!match1[i]) continue;
    while (!match2[k]) k++;
    if (s1[i] !== s2[k]) transpositions++;
    k++;
  }
  return (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;
}

/** Jaro-Winkler: Jaro + common-prefix bonus (max 4 chars, factor 0.1). */
function jaroWinkler(s1, s2) {
  const j = jaro(String(s1), String(s2));
  let prefix = 0;
  const a = String(s1);
  const b = String(s2);
  while (prefix < 4 && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  return j + prefix * 0.1 * (1 - j);
}

module.exports = { jaccard, jaro, jaroWinkler };
