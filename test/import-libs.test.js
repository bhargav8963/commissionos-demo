'use strict';
/**
 * Unit tests for the pure ingestion libs — no database.
 * lib/columns.js: header auto-detect (spec A2).
 * lib/validate.js: validation rules (spec A3).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { detectMapping, normalizeHeader } = require('../lib/columns');
const { validateRows } = require('../lib/validate');

// ---------------------------------------------------------------- columns
test('columns: exact synonyms score 0.95 for every canonical field', () => {
  const m = detectMapping(['Equip Tag', 'Point Name', 'Description', 'Point Type', 'Units', 'System', 'Location']);
  for (const f of ['equipment', 'point_name', 'description', 'type', 'units', 'system', 'location']) {
    assert.equal(m[f].confidence, 0.95, f);
  }
  assert.equal(m.equipment.source_header, 'Equip Tag');
  assert.equal(m.point_name.source_header, 'Point Name');
  assert.equal(m.units.source_header, 'Units');
});

test('columns: normalization is case/delimiter insensitive', () => {
  assert.equal(normalizeHeader('  Equip-Tag '), 'equiptag');
  assert.equal(normalizeHeader('POINT_NAME'), 'pointname');
  const m = detectMapping(['EQUIP_TAG', 'point  name']);
  assert.equal(m.equipment.source_header, 'EQUIP_TAG');
  assert.equal(m.point_name.confidence, 0.95);
});

test('columns: prefix/substring match scores 0.7', () => {
  const m = detectMapping(['Equipment Tag Name', 'Object Name Ref', 'Engineering Units', 'Area Path']);
  assert.deepEqual(m.equipment, { source_header: 'Equipment Tag Name', confidence: 0.7 });
  assert.deepEqual(m.point_name, { source_header: 'Object Name Ref', confidence: 0.7 });
  assert.equal(m.units.confidence, 0.95); // exact synonym
  assert.equal(m.location.confidence, 0.95); // 'Area Path' -> 'areapath' exact
});

test('columns: unmatched headers yield null fields; each header used once', () => {
  const m = detectMapping(['Foo', 'Bar', 'Tag']);
  assert.equal(m.equipment.source_header, 'Tag');
  assert.equal(m.point_name, null);
  assert.equal(m.description, null);
  // 'Tag' claimed by equipment must not also feed another field.
  const used = Object.values(m).filter(Boolean).map((x) => x.source_header);
  assert.equal(new Set(used).size, used.length);
});

test('columns: best-confidence header wins per field', () => {
  // 'Tag' (exact, 0.95) beats 'Tagged Item' (substring, 0.7) regardless of order.
  const m = detectMapping(['Tagged Item', 'Tag']);
  assert.deepEqual(m.equipment, { source_header: 'Tag', confidence: 0.95 });
});

// ---------------------------------------------------------------- validate
const MAPPING = { equipment: 'Tag', point_name: 'Name', description: 'Desc', type: 'Type', units: 'U', system: null, location: null };

test('validate: clean rows produce no errors, only context warnings', () => {
  const rows = [
    { Tag: 'AHU-1', Name: 'SAT', Desc: 'Supply Air Temp', Type: 'AI', U: '°F' },
    { Tag: 'AHU-1', Name: 'RAT', Desc: 'Return Air Temp', Type: 'AI', U: '°F' },
  ];
  const v = validateRows(rows, MAPPING, { knownEquipment: new Set(['AHU-1']) });
  assert.equal(v.errors.length, 0);
  assert.equal(v.warnings.length, 0);
  assert.deepEqual(v.counts, { rows: 2, errors: 0, warnings: 0 });
});

test('validate: duplicate (equipment, point_name) pair is an ERROR', () => {
  const rows = [
    { Tag: 'AHU-1', Name: 'SAT', U: '' },
    { Tag: 'AHU-1', Name: 'SAT', U: '' },
    { Tag: 'AHU-1', Name: 'RAT', U: '' },
  ];
  const v = validateRows(rows, MAPPING, {});
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].rule, 'duplicate_pair');
  assert.equal(v.errors[0].row, 2); // second occurrence flagged
});

test('validate: missing required cell is an ERROR', () => {
  const rows = [{ Tag: '', Name: 'SAT', U: '' }, { Tag: 'AHU-1', Name: '  ', U: '' }];
  const v = validateRows(rows, MAPPING, {});
  assert.equal(v.errors.length, 2);
  assert.ok(v.errors.every((e) => e.rule === 'missing_required'));
});

test('validate: unmapped required fields block with one error each', () => {
  const v = validateRows([{ Tag: 'X' }], { equipment: null, point_name: null }, {});
  assert.equal(v.errors.length, 2);
  assert.ok(v.errors.every((e) => e.rule === 'unmapped_required_field'));
});

test('validate: unknown equipment warns once per tag', () => {
  const rows = [
    { Tag: 'NEW-1', Name: 'A', U: '' },
    { Tag: 'NEW-1', Name: 'B', U: '' },
    { Tag: 'OLD-1', Name: 'C', U: '' },
  ];
  const v = validateRows(rows, MAPPING, { knownEquipment: new Set(['OLD-1']) });
  assert.equal(v.warnings.length, 1);
  assert.equal(v.warnings[0].rule, 'unknown_equipment');
});

test('validate: unrecognized units warn; empty units are skipped', () => {
  const rows = [
    { Tag: 'A', Name: 'P1', U: 'furlongs' },
    { Tag: 'A', Name: 'P2', U: 'furlongs' }, // same value → one warning
    { Tag: 'A', Name: 'P3', U: '' }, // empty → skipped
    { Tag: 'A', Name: 'P4', U: '°F' }, // known → no warning
  ];
  const v = validateRows(rows, MAPPING, {});
  assert.equal(v.warnings.length, 1);
  assert.equal(v.warnings[0].rule, 'unrecognized_units');
});

test('validate: row-count delta >50% warns', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ Tag: 'A', Name: `P${i}`, U: '' }));
  const big = validateRows(mk(4), MAPPING, { previousRowCount: 10 });
  assert.equal(big.warnings.filter((w) => w.rule === 'row_count_delta').length, 1);
  const small = validateRows(mk(6), MAPPING, { previousRowCount: 10 });
  assert.equal(small.warnings.filter((w) => w.rule === 'row_count_delta').length, 0);
  const none = validateRows(mk(4), MAPPING, { previousRowCount: null });
  assert.equal(none.warnings.length, 0);
});
