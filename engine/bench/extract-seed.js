'use strict';
/**
 * Corpus extractor (spec B3). Seeds the TEST database, then extracts the
 * (schedule, live inventory, ground-truth mapping) triple to
 * engine/bench/corpus/seed.json. The corpus is committed as a static file so
 * the bench runs offline; regenerate only when seed.js changes.
 *
 * Ground truth: every mapping with a live point pairs dp.name <-> live
 * raw_name (the 8 'unmapped' seed rows never got a live point, so truth
 * covers the 53 mapped pairs).
 *
 * Usage: node engine/bench/extract-seed.js
 */
process.env.DATABASE_URL = 'postgres://commissionos:commissionos@localhost:5433/commissionos_test';
process.env.NODE_ENV = 'test';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
execSync(`node ${path.join(root, 'seed.js')} --force`, {
  env: { ...process.env },
  stdio: 'inherit',
});

const { query, close } = require(path.join(root, 'db'));

(async () => {
  const schedule = (await query(
    `SELECT dp.design_point_id, dp.name, dp.description, dp.expected_type, dp.expected_units,
            e.tag AS equipment_tag
     FROM design_point dp JOIN equipment e ON e.equipment_id = dp.equipment_id
     ORDER BY dp.design_point_id`
  )).rows;

  const live = (await query(
    `SELECT lp.live_point_id, lp.live_device_id, lp.object_type, lp.raw_name,
            lp.raw_description, lp.normalized_units
     FROM live_point lp
     ORDER BY lp.live_point_id`
  )).rows;

  const truthRows = (await query(
    `SELECT dp.name AS design_point_name, lp.raw_name AS live_raw_name
     FROM mapping m
     JOIN design_point dp ON dp.design_point_id = m.design_point_id
     JOIN live_point lp ON lp.live_point_id = m.live_point_id
     ORDER BY dp.name`
  )).rows;
  const truth = {};
  for (const r of truthRows) truth[r.design_point_name] = r.live_raw_name;

  const corpus = {
    name: 'seed',
    description: 'CommissionOS seed dataset (engine/bench/extract-seed.js). Truth = the 53 mapped seed pairs.',
    schedule,
    live,
    truth,
  };
  const out = path.join(__dirname, 'corpus', 'seed.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(corpus, null, 2) + '\n');
  console.log(`Wrote ${out}: ${schedule.length} design points, ${live.length} live points, ${truthRows.length} truth pairs`);
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => close());
