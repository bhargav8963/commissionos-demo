'use strict';
/**
 * Migration 0004 — integrity constraints, hot-path indexes, and the columns
 * needed by the concurrency/lockout fixes.
 *
 * Integrity (each of these turns a class of silent corruption into an error):
 *  - ledger_event UNIQUE (project_id, prev_sha256): a forked hash chain (two
 *    appends chaining off the same head) becomes a 23505 the writer can retry,
 *    instead of permanent, unrepairable audit corruption.
 *  - verification_event: client_event_uuid was globally UNIQUE, which let one
 *    tenant probe another's uuids (and silently suppress their events). Scoped
 *    to (project_id, client_event_uuid).
 *  - equipment UNIQUE (project_id, tag) and design_point UNIQUE
 *    (equipment_id, name): point identity is what the import's duplicate rule
 *    protects; the DB now enforces it too.
 *  - mapping: partial UNIQUE on (project_id, live_point_id) so one live point
 *    can never back two design points.
 *
 * match_label.live_point_id: B4 labels were unusable for a future ranker
 * because the rejected/assigned live point was not recorded (reject nulls it
 * on the mapping in the same transaction).
 *
 * app_user failed_login_count / locked_until: per-account throttle (C1).
 *
 * idempotency_key: replay cache for Idempotency-Key on POSTs (v2.1 §11.1).
 *
 * Indexes: every FK and project_id filter used on a hot path. Notably
 * ledger_event (project_id, ledger_seq DESC) — the chain-head read runs inside
 * every mutating transaction, so a tail scan there widens the window for
 * exactly the contention the UNIQUE above now catches.
 */

exports.up = (pgm) => {
  // A ledger that was ALREADY forked (two events chaining off one head, the
  // failure this migration's UNIQUE index exists to prevent) cannot be repaired
  // here: silently rewriting audit history is worse than refusing to migrate.
  // Fail with an actionable message instead of a bare constraint violation.
  pgm.sql(`
    DO $$
    DECLARE forked INT;
    BEGIN
      SELECT count(*) INTO forked FROM (
        SELECT project_id, prev_sha256 FROM ledger_event
         GROUP BY project_id, prev_sha256 HAVING count(*) > 1) f;
      IF forked > 0 THEN
        RAISE EXCEPTION
          'Ledger chain is already forked in % place(s): two events share a prev_sha256. '
          'This predates the fix and cannot be auto-repaired without rewriting audit history. '
          'Investigate with: SELECT project_id, prev_sha256, count(*) FROM ledger_event '
          'GROUP BY 1,2 HAVING count(*) > 1;', forked;
      END IF;
    END $$;
  `);

  // ---- de-duplicate anything that would block the new constraints ----------
  // (dev/staging fixtures may predate them; production starts empty.)
  pgm.sql(`
    UPDATE design_point dp SET archived = true
     WHERE archived = false
       AND EXISTS (
         SELECT 1 FROM design_point d2
          WHERE d2.equipment_id = dp.equipment_id AND d2.name = dp.name
            AND d2.design_point_id < dp.design_point_id);
  `);
  pgm.sql(`
    UPDATE mapping m SET live_point_id = NULL
     WHERE live_point_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM mapping m2
          WHERE m2.project_id = m.project_id AND m2.live_point_id = m.live_point_id
            AND m2.mapping_id < m.mapping_id);
  `);

  // ---- integrity ----------------------------------------------------------
  pgm.sql(`
    ALTER TABLE verification_event
      DROP CONSTRAINT IF EXISTS verification_event_client_event_uuid_key;
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS verification_event_project_uuid_key
      ON verification_event (project_id, client_event_uuid);
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS ledger_event_project_prev_key
      ON ledger_event (project_id, prev_sha256);
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS equipment_project_tag_key
      ON equipment (project_id, tag);
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS design_point_equipment_name_key
      ON design_point (equipment_id, name);
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS mapping_project_live_point_key
      ON mapping (project_id, live_point_id) WHERE live_point_id IS NOT NULL;
  `);

  // ---- new columns --------------------------------------------------------
  pgm.sql('ALTER TABLE match_label ADD COLUMN IF NOT EXISTS live_point_id INT REFERENCES live_point;');
  pgm.sql(`
    ALTER TABLE app_user
      ADD COLUMN IF NOT EXISTS failed_login_count INT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
  `);

  pgm.sql(`
    CREATE TABLE IF NOT EXISTS idempotency_key (
      key           TEXT PRIMARY KEY,
      user_id       INT NOT NULL REFERENCES app_user,
      method        TEXT NOT NULL,
      path          TEXT NOT NULL,
      status        INT,
      response_json JSONB,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // ---- indexes ------------------------------------------------------------
  const idx = [
    ['ledger_event_project_seq_idx', 'ledger_event (project_id, ledger_seq DESC)'],
    ['mapping_project_state_idx', 'mapping (project_id, state)'],
    ['mapping_design_point_idx', 'mapping (design_point_id)'],
    ['design_point_project_idx', 'design_point (project_id)'],
    ['design_point_equipment_idx', 'design_point (equipment_id)'],
    ['equipment_project_idx', 'equipment (project_id)'],
    ['live_point_device_idx', 'live_point (live_device_id)'],
    ['live_device_gateway_idx', 'live_device (gateway_id)'],
    ['gateway_project_idx', 'gateway (project_id)'],
    ['verification_event_project_type_idx', 'verification_event (project_id, event_type, occurred_at)'],
    ['verification_event_mapping_idx', 'verification_event (mapping_id)'],
    ['issue_project_state_idx', 'issue (project_id, state)'],
    ['issue_mapping_idx', 'issue (mapping_id)'],
    ['issue_opened_from_event_idx', 'issue (opened_from_event)'],
    ['session_user_idx', 'session (user_id)'],
    ['session_expires_idx', 'session (expires_at)'],
    ['match_label_project_idx', 'match_label (project_id)'],
    ['work_item_mapping_idx', 'work_item (mapping_id)'],
    ['work_package_project_idx', 'work_package (project_id)'],
    ['import_project_idx', 'import (project_id)'],
    ['schedule_revision_project_idx', 'schedule_revision (project_id)'],
    ['project_member_user_idx', 'project_member (user_id)'],
    ['org_abbreviation_org_idx', 'org_abbreviation (org_id)'],
  ];
  for (const [name, def] of idx) {
    pgm.sql(`CREATE INDEX IF NOT EXISTS ${name} ON ${def};`);
  }
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS idempotency_key;');
  pgm.sql(`
    ALTER TABLE app_user
      DROP COLUMN IF EXISTS failed_login_count,
      DROP COLUMN IF EXISTS locked_until;
  `);
  pgm.sql('ALTER TABLE match_label DROP COLUMN IF EXISTS live_point_id;');
  for (const n of [
    'verification_event_project_uuid_key', 'ledger_event_project_prev_key',
    'equipment_project_tag_key', 'design_point_equipment_name_key',
    'mapping_project_live_point_key', 'ledger_event_project_seq_idx',
    'mapping_project_state_idx', 'mapping_design_point_idx', 'design_point_project_idx',
    'design_point_equipment_idx', 'equipment_project_idx', 'live_point_device_idx',
    'live_device_gateway_idx', 'gateway_project_idx', 'verification_event_project_type_idx',
    'verification_event_mapping_idx', 'issue_project_state_idx', 'issue_mapping_idx',
    'issue_opened_from_event_idx', 'session_user_idx', 'session_expires_idx',
    'match_label_project_idx', 'work_item_mapping_idx', 'work_package_project_idx',
    'import_project_idx', 'schedule_revision_project_idx', 'project_member_user_idx',
    'org_abbreviation_org_idx',
  ]) {
    pgm.sql(`DROP INDEX IF EXISTS ${n};`);
  }
  pgm.sql('ALTER TABLE verification_event ADD CONSTRAINT verification_event_client_event_uuid_key UNIQUE (client_event_uuid);');
};
