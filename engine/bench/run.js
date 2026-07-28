'use strict';
/**
 * Engine benchmark harness (spec B3) — offline, no DB.
 * For each corpus in engine/bench/corpus/*.json: run the pure engine over
 * (schedule x live) with equipment-anchor context, then print coverage (%
 * of truth pairs where the correct live point is the top suggestion) and
 * high-tier precision (% of >=0.85 suggestions that are correct).
 *
 * Ratchet: exits 1 when any metric regresses below engine/bench/baseline.json.
 * Update the baseline only via: node engine/bench/run.js --update-baseline
 *
 * Locality context: the corpus carries no mapping states, so truth pairs are
 * treated as confirmed siblings (>=3 on a device activates the prior).
 */
const fs = require('fs');
const path = require('path');
const { loadDictionary } = require('../index');
const { runMatch, buildDeviceStats } = require('../suggest');

const HIGH_TIER = 0.85;
const corpusDir = path.join(__dirname, 'corpus');
const baselinePath = path.join(__dirname, 'baseline.json');
const updateBaseline = process.argv.includes('--update-baseline');

// The bench must resolve its dictionary exactly the way suggestForProject
// does — it previously reached past loadDictionary() and unwrapped .map
// itself, so a production-only dictionary bug was structurally invisible here.
async function runCorpus(corpus) {
  const dict = await loadDictionary(null, null);
  const stats = buildDeviceStats(
    Object.entries(corpus.truth).map(([dpName, liveRaw]) => {
      const dp = corpus.schedule.find((d) => d.name === dpName);
      const lp = corpus.live.find((l) => l.raw_name === liveRaw);
      return { key: dp.equipment_tag, device: lp.live_device_id, confirmed: true };
    })
  );

  const t0 = process.hrtime.bigint();
  const { assignments } = runMatch({
    designPoints: corpus.schedule,
    livePoints: corpus.live,
    dict: dict.map,
    stats,
    keyOf: (dp) => dp.equipment_tag,
  });
  if (!Object.keys(dict.map).length) throw new Error('bench: empty abbreviation dictionary');
  const durationMs = Number(process.hrtime.bigint() - t0) / 1e6;

  const byDesignName = new Map();
  for (const a of assignments) {
    const dp = corpus.schedule.find((d) => d.design_point_id === a.design_point_id);
    byDesignName.set(dp.name, a);
  }

  const truthEntries = Object.entries(corpus.truth);
  let covered = 0;
  for (const [dpName, liveRaw] of truthEntries) {
    const a = byDesignName.get(dpName);
    if (a && a.raw_name === liveRaw) covered++;
  }
  const coverage = truthEntries.length ? covered / truthEntries.length : 1;

  const truthSet = new Set(truthEntries.map(([d, l]) => `${d} -> ${l}`));
  const highTier = assignments.filter((a) => a.score >= HIGH_TIER);
  const highCorrect = highTier.filter((a) => {
    const dp = corpus.schedule.find((d) => d.design_point_id === a.design_point_id);
    return truthSet.has(`${dp.name} -> ${a.raw_name}`);
  });
  const precision = highTier.length ? highCorrect.length / highTier.length : 1;

  return {
    coverage: +coverage.toFixed(4),
    high_tier_precision: +precision.toFixed(4),
    truth_pairs: truthEntries.length,
    covered,
    high_tier: highTier.length,
    high_correct: highCorrect.length,
    duration_ms: +durationMs.toFixed(1),
  };
}

const files = fs.readdirSync(corpusDir).filter((f) => f.endsWith('.json')).sort();
if (!files.length) {
  console.error(`No corpus files in ${corpusDir} — run engine/bench/extract-seed.js first.`);
  process.exit(1);
}

async function main() {
  const baseline = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : {};
  const results = {};
  let failed = false;

  console.log('corpus   truth  covered  coverage  high-tier  correct  precision  duration');
  for (const f of files) {
    const corpus = JSON.parse(fs.readFileSync(path.join(corpusDir, f), 'utf8'));
    const r = await runCorpus(corpus);
    results[corpus.name] = { coverage: r.coverage, high_tier_precision: r.high_tier_precision };
    console.log(
      [
        corpus.name.padEnd(8),
        String(r.truth_pairs).padEnd(6),
        String(r.covered).padEnd(8),
        (r.coverage * 100).toFixed(1).padStart(6) + '%',
        String(r.high_tier).padStart(10),
        String(r.high_correct).padStart(8),
        (r.high_tier_precision * 100).toFixed(1).padStart(9) + '%',
        r.duration_ms.toFixed(1).padStart(9) + ' ms',
      ].join(' ')
    );
    const base = baseline[corpus.name];
    if (base) {
      if (r.coverage < base.coverage) {
        console.error(`REGRESSION ${corpus.name}: coverage ${r.coverage} < baseline ${base.coverage}`);
        failed = true;
      }
      if (r.high_tier_precision < base.high_tier_precision) {
        console.error(`REGRESSION ${corpus.name}: precision ${r.high_tier_precision} < baseline ${base.high_tier_precision}`);
        failed = true;
      }
    }
  }

  if (updateBaseline) {
    fs.writeFileSync(baselinePath, JSON.stringify(results, null, 2) + '\n');
    console.log(`Baseline updated: ${baselinePath}`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
