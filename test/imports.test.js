'use strict';
/**
 * Workstream A integration tests (spec §4): upload → auto-detect → mapping →
 * validation → commit/revision diff → dispositions → engine trigger, plus
 * XLSX, sheet picker, import profiles, and RBAC.
 *
 * Tests run sequentially against one reseeded database; revision labels
 * (Rev A, Rev B, …) accumulate across tests in file order.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const ExcelJS = require('exceljs');
const { app, db, USERS, reseed, login, projectId } = require('./helpers');

let pid, mgr, tech;

test.before(async () => {
  reseed();
  pid = await projectId();
  mgr = await login(USERS.priya);
  tech = await login(USERS.marcus);
});
test.after(() => db.close());

const as = (cookie) => supertest.agent(app).set('Cookie', `cos_session=${cookie}`);
const base = () => `/api/v1/projects/${pid}`;

// ---------------------------------------------------------------- fixtures
const HEADERS = ['Equip Tag', 'Point Name', 'Description', 'Point Type', 'Units', 'System', 'Location'];
const esc = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csvOf = (rows, headers = HEADERS) =>
  Buffer.from([headers.join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n'), 'utf8');

const GOOD_ROWS = [
  ['CRAH-2-05', 'SAT', 'Supply Air Temp', 'AI', '°F', 'mechanical', 'DH2'],
  ['CRAH-2-05', 'RAT', 'Return Air Temp', 'AI', '°F', 'mechanical', 'DH2'],
  ['CH-03', 'CHWST', 'Chilled Water Supply Temp', 'AI', '°F', 'mechanical', 'DH2'],
];
// Rev B: RAT description changed, CHWST dropped, FAN_SS added.
const MODIFIED_ROWS = [
  ['CRAH-2-05', 'SAT', 'Supply Air Temp', 'AI', '°F', 'mechanical', 'DH2'],
  ['CRAH-2-05', 'RAT', 'Return Air Temperature', 'AI', '°F', 'mechanical', 'DH2'],
  ['CRAH-2-05', 'FAN_SS', 'Fan Start/Stop Status', 'BI', '', 'mechanical', 'DH2'],
];
const DUP_ROWS = [
  ['ZZ-99', 'X1', 'Mystery Point', 'AI', 'furlongs', '', ''],
  ['ZZ-99', 'X1', 'Mystery Point', 'AI', 'furlongs', '', ''], // duplicate pair
  ['', 'ORPHAN', 'No equipment tag', 'AI', '°F', '', ''], // missing tag
];

async function xlsxBuffer(sheets) {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name);
    for (const r of s.rows) ws.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const uploadCsv = (agent, rows, filename = 'schedule.csv') =>
  agent.post(`${base()}/imports`).attach('file', csvOf(rows), filename);

const ledgerCount = async (kind) =>
  (await db.query('SELECT COUNT(*)::int AS c FROM ledger_event WHERE project_id = $1 AND event_kind = $2', [pid, kind])).rows[0].c;

// ---------------------------------------------------------------- upload + auto-detect
let importA; // the import committed as Rev A

test('upload CSV → parsed, auto-detected mapping with confidences', async () => {
  const res = await uploadCsv(as(mgr), GOOD_ROWS);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  importA = res.body.import_id;
  assert.equal(res.body.filename, 'schedule.csv');
  assert.equal(res.body.row_count, 3);
  assert.equal(res.body.status, 'mapped');
  assert.ok(Array.isArray(res.body.headers));
  assert.deepEqual(res.body.detected_mapping.equipment, { source_header: 'Equip Tag', confidence: 0.95 });
  assert.deepEqual(res.body.detected_mapping.point_name, { source_header: 'Point Name', confidence: 0.95 });
  assert.equal(res.body.detected_mapping.description.confidence, 0.95);
  assert.equal(res.body.detected_mapping.type.confidence, 0.95);
  assert.equal(res.body.detected_mapping.units.confidence, 0.95);

  const det = await as(mgr).get(`${base()}/imports/${importA}`);
  assert.equal(det.status, 200);
  assert.equal(det.body.validation.counts.rows, 3);
  assert.equal(det.body.validation.counts.errors, 0);
  // CRAH-2-05 / CH-03 are not seeded equipment → auto-create warnings.
  const warnedTags = det.body.validation.warnings.filter((w) => w.rule === 'unknown_equipment');
  assert.equal(warnedTags.length, 2);
});

test('PUT mapping merges a subset and re-validates → validated', async () => {
  const res = await as(mgr)
    .put(`${base()}/imports/${importA}/mapping`)
    .send({ mapping: { location: null } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, 'validated');
  assert.equal(res.body.mapping.location, null); // explicit unmap
  assert.equal(res.body.mapping.equipment, 'Equip Tag'); // untouched fields kept
  assert.equal(res.body.validation.counts.errors, 0);

  const bad = await as(mgr)
    .put(`${base()}/imports/${importA}/mapping`)
    .send({ mapping: { equipment: 'No Such Column' } });
  assert.equal(bad.status, 400);
});

// ---------------------------------------------------------------- validation blocks commit
test('validation report: duplicate pair + missing tag are errors, commit refused 409', async () => {
  const up = await uploadCsv(as(mgr), DUP_ROWS, 'dup.csv');
  assert.equal(up.status, 200);
  const dupImport = up.body.import_id;

  const det = await as(mgr).get(`${base()}/imports/${dupImport}`);
  const v = det.body.validation;
  assert.equal(v.counts.errors, 2);
  assert.ok(v.errors.some((e) => e.rule === 'duplicate_pair'));
  assert.ok(v.errors.some((e) => e.rule === 'missing_required'));
  assert.ok(v.warnings.some((w) => w.rule === 'unknown_equipment'));
  assert.ok(v.warnings.some((w) => w.rule === 'unrecognized_units'));

  const commit = await as(mgr).post(`${base()}/imports/${dupImport}/commit`).send({});
  assert.equal(commit.status, 409);
  assert.match(commit.headers['content-type'], /application\/problem\+json/);
  assert.ok(commit.body.validation.errors.length >= 2);

  // Still not committed afterwards.
  const after = await as(mgr).get(`${base()}/imports/${dupImport}`);
  assert.equal(after.body.status, 'mapped');
});

// ---------------------------------------------------------------- Rev A commit
let revA;
test('commit Rev A → equipment + design points + mappings created, engine ran, ledger written', async () => {
  const beforeCommitted = await ledgerCount('revision_committed');
  const res = await as(mgr).post(`${base()}/imports/${importA}/commit`).send({});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  revA = res.body.revision_id;
  assert.equal(res.body.label, 'Rev A');
  assert.equal(res.body.diff.added.length, 3);
  assert.equal(res.body.diff.changed.length, 0);
  assert.ok(res.body.engine.scored >= 3);
  assert.ok(res.body.engine.suggested >= 1); // engine ran (spec A4)

  const { rows: eq } = await db.query(
    "SELECT tag, equipment_type FROM equipment WHERE project_id = $1 AND tag IN ('CRAH-2-05', 'CH-03')", [pid]);
  assert.equal(eq.length, 2); // unknown equipment auto-created

  const { rows: dps } = await db.query(
    `SELECT dp.design_point_id, dp.revision_id, m.state
       FROM design_point dp
       JOIN equipment e ON e.equipment_id = dp.equipment_id
       JOIN mapping m ON m.design_point_id = dp.design_point_id
      WHERE dp.project_id = $1 AND e.tag IN ('CRAH-2-05', 'CH-03')`, [pid]);
  assert.equal(dps.length, 3);
  assert.ok(dps.every((d) => d.revision_id === revA));
  assert.ok(dps.every((d) => ['unmapped', 'suggested'].includes(d.state)));

  assert.equal(await ledgerCount('revision_committed'), beforeCommitted + 1);

  // Re-commit is refused.
  const again = await as(mgr).post(`${base()}/imports/${importA}/commit`).send({});
  assert.equal(again.status, 409);
});

test('GET /imports lists the committed import with its revision label', async () => {
  const res = await as(mgr).get(`${base()}/imports`);
  assert.equal(res.status, 200);
  const row = res.body.find((i) => i.import_id === importA);
  assert.ok(row);
  assert.equal(row.status, 'committed');
  assert.equal(row.revision_label, 'Rev A');
});

// ---------------------------------------------------------------- Rev B diff
test('modified file → Rev B diff {added:1, changed:1, removed:1}; removed archived, never deleted', async () => {
  const up = await uploadCsv(as(mgr), MODIFIED_ROWS, 'rev-b.csv');
  assert.equal(up.status, 200);
  const res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.label, 'Rev B');
  assert.equal(res.body.diff.added.length, 1);
  assert.equal(res.body.diff.added[0].name, 'FAN_SS');
  assert.equal(res.body.diff.changed.length, 1);
  assert.equal(res.body.diff.changed[0].name, 'RAT');
  assert.deepEqual(res.body.diff.changed[0].changes.description, { from: 'Return Air Temp', to: 'Return Air Temperature' });
  assert.equal(res.body.diff.removed.length, 1);
  assert.equal(res.body.diff.removed[0].name, 'CHWST');

  const { rows } = await db.query(
    `SELECT dp.archived FROM design_point dp JOIN equipment e ON e.equipment_id = dp.equipment_id
      WHERE dp.project_id = $1 AND e.tag = 'CH-03' AND dp.name = 'CHWST'`, [pid]);
  assert.equal(rows.length, 1); // still there — archived, not deleted
  assert.equal(rows[0].archived, true);
});

test('re-importing the identical file → empty diff (spec A5 no-op)', async () => {
  const up = await uploadCsv(as(mgr), MODIFIED_ROWS, 'rev-c.csv');
  assert.equal(up.status, 200);
  const res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.label, 'Rev C'); // revision row still created (history)
  assert.deepEqual(res.body.diff, { added: [], changed: [], removed: [] });
});

test('GET /revisions lists revisions with diff counts; /revisions/:id returns full diff', async () => {
  const list = await as(mgr).get(`${base()}/revisions`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.map((r) => r.label), ['Rev A', 'Rev B', 'Rev C']);
  assert.deepEqual(list.body[1].counts, { added: 1, changed: 1, removed: 1 });
  assert.deepEqual(list.body[2].counts, { added: 0, changed: 0, removed: 0 });

  const one = await as(mgr).get(`${base()}/revisions/${revA}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.diff.added.length, 3);

  const missing = await as(mgr).get(`${base()}/revisions/999999`);
  assert.equal(missing.status, 404);
});

// ---------------------------------------------------------------- dispositions
test('changed verified point → 409 needs_dispositions; reset_unmapped and keep_verification honored', async () => {
  const { rows: sat } = await db.query(
    `SELECT dp.design_point_id, m.mapping_id
       FROM design_point dp
       JOIN equipment e ON e.equipment_id = dp.equipment_id
       JOIN mapping m ON m.design_point_id = dp.design_point_id
      WHERE dp.project_id = $1 AND e.tag = 'CRAH-2-05' AND dp.name = 'SAT'`, [pid]);
  const dpId = sat[0].design_point_id;
  const mid = sat[0].mapping_id;
  await db.query("UPDATE mapping SET state = 'verified', confidence = 0.9, live_point_id = NULL WHERE mapping_id = $1", [mid]);

  const changedRows = (desc) => [
    ['CRAH-2-05', 'SAT', desc, 'AI', '°F', 'mechanical', 'DH2'],
    ...MODIFIED_ROWS.slice(1),
  ];

  // 1) Commit without dispositions → 409 naming the point.
  let up = await uploadCsv(as(mgr), changedRows('Supply Air Temperature'), 'rev-d.csv');
  let res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(res.status, 409);
  assert.match(res.headers['content-type'], /application\/problem\+json/);
  assert.deepEqual(res.body.needs_dispositions, [dpId]);
  // Rolled back: no new revision yet.
  assert.equal((await as(mgr).get(`${base()}/revisions`)).body.length, 3);

  // 2) reset_unmapped → mapping leaves verified, disposition recorded, ledger event.
  const dispBefore = await ledgerCount('revision_disposition');
  res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`)
    .send({ dispositions: { [dpId]: 'reset_unmapped' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let dp = (await db.query('SELECT disposition FROM design_point WHERE design_point_id = $1', [dpId])).rows[0];
  assert.equal(dp.disposition, 'reset_unmapped');
  let m = (await db.query('SELECT state, confidence, live_point_id, approved_by FROM mapping WHERE mapping_id = $1', [mid])).rows[0];
  assert.notEqual(m.state, 'verified'); // engine may already have re-suggested it (spec A4)
  assert.notEqual(m.confidence, 0.9); // the verified confidence is gone
  assert.equal(await ledgerCount('revision_disposition'), dispBefore + 1);

  // 3) keep_verification → mapping untouched, stays verified.
  await db.query("UPDATE mapping SET state = 'verified', confidence = 0.9, live_point_id = NULL WHERE mapping_id = $1", [mid]);
  up = await uploadCsv(as(mgr), changedRows('Discharge Air Temp'), 'rev-e.csv');
  res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`)
    .send({ dispositions: { [dpId]: 'keep_verification' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  dp = (await db.query('SELECT disposition FROM design_point WHERE design_point_id = $1', [dpId])).rows[0];
  assert.equal(dp.disposition, 'keep_verification');
  m = (await db.query('SELECT state, confidence FROM mapping WHERE mapping_id = $1', [mid])).rows[0];
  assert.equal(m.state, 'verified');
  assert.equal(m.confidence, 0.9);

  const bad = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`)
    .send({ dispositions: { [dpId]: 'bogus' } });
  assert.equal(bad.status, 409); // already committed, and value invalid anyway
});

// ---------------------------------------------------------------- XLSX
test('single-sheet XLSX uploads, detects, and commits', async () => {
  const buf = await xlsxBuffer([
    { name: 'Schedule', rows: [HEADERS, ['AHU-01', 'SAT', 'Supply Air Temp', 'AI', '°F', 'mechanical', 'DH2']] },
  ]);
  const up = await as(mgr).post(`${base()}/imports`).attach('file', buf, 'points.xlsx');
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.row_count, 1);
  assert.equal(up.body.detected_mapping.equipment.source_header, 'Equip Tag');

  const res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.diff.added.length, 1);
  assert.equal(res.body.diff.added[0].equipment_tag, 'AHU-01');
});

test('multi-sheet XLSX → needs_sheet_picker, then PUT sheet selects and parses', async () => {
  const buf = await xlsxBuffer([
    { name: 'Notes', rows: [['Ignore me'], ['nothing here']] },
    { name: 'Schedule', rows: [HEADERS, ['AHU-02', 'SAT', 'Supply Air Temp', 'AI', '°F', 'mechanical', 'DH2']] },
  ]);
  const up = await as(mgr).post(`${base()}/imports`).attach('file', buf, 'multi.xlsx');
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.needs_sheet_picker, true);
  assert.deepEqual(up.body.sheets, ['Notes', 'Schedule']);
  assert.equal(up.body.status, 'parsing');

  // Commit is refused while the sheet choice is pending.
  const early = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(early.status, 409);

  const bad = await as(mgr).put(`${base()}/imports/${up.body.import_id}/sheet`).send({ sheet: 'Nope' });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.sheets.includes('Schedule'));

  const pick = await as(mgr).put(`${base()}/imports/${up.body.import_id}/sheet`).send({ sheet: 'Schedule' });
  assert.equal(pick.status, 200, JSON.stringify(pick.body));
  assert.equal(pick.body.row_count, 1);
  assert.equal(pick.body.detected_mapping.equipment.source_header, 'Equip Tag');

  const res = await as(mgr).post(`${base()}/imports/${up.body.import_id}/commit`).send({});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.diff.added.length, 1);
  assert.equal(res.body.diff.added[0].equipment_tag, 'AHU-02');
});

// ---------------------------------------------------------------- import profiles
test('save_profile persists an org profile; next matching upload auto-applies it', async () => {
  const up1 = await uploadCsv(as(mgr), [['VAV-9', 'SAT', 'Supply Air Temp', 'AI', '°F', '', '']], 'profile-src.csv');
  assert.equal(up1.status, 200);
  const put = await as(mgr)
    .put(`${base()}/imports/${up1.body.import_id}/mapping`)
    .send({ save_profile: 'Meridian-MEP v2' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.saved_profile, 'Meridian-MEP v2');

  const up2 = await uploadCsv(as(mgr), [['VAV-10', 'RAT', 'Return Air Temp', 'AI', '°F', '', '']], 'profile-applied.csv');
  assert.equal(up2.status, 200);
  assert.equal(up2.body.applied_profile, 'Meridian-MEP v2');
  assert.deepEqual(up2.body.detected_mapping.equipment, { source_header: 'Equip Tag', confidence: 1.0 });
});

// ---------------------------------------------------------------- misc / RBAC
test('RBAC: technician → 403, anonymous → 401 on POST /imports', async () => {
  const techRes = await uploadCsv(as(tech), GOOD_ROWS);
  assert.equal(techRes.status, 403);
  assert.match(techRes.headers['content-type'], /application\/problem\+json/);

  const anon = await supertest(app).post(`${base()}/imports`).attach('file', csvOf(GOOD_ROWS), 'schedule.csv');
  assert.equal(anon.status, 401);

  const techList = await as(tech).get(`${base()}/imports`);
  assert.equal(techList.status, 403);
});

test('unsupported file type → 415 problem+json', async () => {
  const res = await as(mgr).post(`${base()}/imports`).attach('file', Buffer.from('hello'), 'notes.txt');
  assert.equal(res.status, 415);
  assert.match(res.headers['content-type'], /application\/problem\+json/);
});

test('cross-project import access → 404 (no existence leak)', async () => {
  const otherPid = pid + 9999; // nonexistent → requireProject 404s first
  const res = await as(mgr).get(`/api/v1/projects/${otherPid}/imports`);
  assert.equal(res.status, 404);
});
