'use strict';
/**
 * Migration 0002 — org-extensible abbreviation dictionary (spec C3/B1).
 * Rows override / extend the versioned base dictionary that ships in
 * engine/data/abbreviations.json; org entries win on key conflict.
 */

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE org_abbreviation (
      org_id    INT NOT NULL REFERENCES org,
      abbrev    TEXT NOT NULL,
      expansion TEXT NOT NULL,
      PRIMARY KEY (org_id, abbrev)
    );
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS org_abbreviation;');
};
