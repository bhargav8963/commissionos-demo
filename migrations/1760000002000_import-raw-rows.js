'use strict';
/**
 * Migration 0003 — durable import parse artifacts (spec A1).
 * raw_rows_json: parsed rows (array of objects keyed by ORIGINAL headers) so
 *   validation/re-commit never re-read the uploaded file.
 * headers_json: original header order (JSONB does not preserve object key
 *   order, so headers are stored separately as an array).
 * storage_path: location of the raw uploaded file (local uploads/ dir is the
 *   MVP stand-in for object storage).
 * sheet: chosen worksheet name for multi-sheet workbooks.
 */

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE import
      ADD COLUMN raw_rows_json JSONB,
      ADD COLUMN headers_json  JSONB,
      ADD COLUMN storage_path  TEXT,
      ADD COLUMN sheet         TEXT;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE import
      DROP COLUMN IF EXISTS raw_rows_json,
      DROP COLUMN IF EXISTS headers_json,
      DROP COLUMN IF EXISTS storage_path,
      DROP COLUMN IF EXISTS sheet;
  `);
};
