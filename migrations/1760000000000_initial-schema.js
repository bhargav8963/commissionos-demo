'use strict';
/**
 * Migration 0001 — full CommissionOS target schema (Postgres 15+).
 * Port of the SQLite demo schema plus spec §7 deltas:
 * org / session / project_member / import / import_profile / schedule_revision /
 * match_label / template / attachment / focus_session, real FK constraints,
 * verification_event.client_event_uuid UNIQUE (idempotency backbone),
 * issue UNIQUE(project_id, issue_number).
 *
 * NOTE: ledger_event.payload_json is TEXT (not JSONB) on purpose — the hash
 * chain is computed over the exact JSON.stringify string and must round-trip
 * byte-for-byte for verifyChain.
 */

const DDL = `
CREATE TABLE org (
  org_id      SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE
);

CREATE TABLE app_user (
  user_id       SERIAL PRIMARY KEY,
  org_id        INT NOT NULL REFERENCES org,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner_viewer','technician','integrator','cx_manager')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE session (
  token      TEXT PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES app_user ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE project (
  project_id SERIAL PRIMARY KEY,
  org_id     INT NOT NULL REFERENCES org,
  name       TEXT NOT NULL,
  site       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE project_member (
  project_id INT NOT NULL REFERENCES project ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES app_user ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner_viewer','technician','integrator','cx_manager')),
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE import (
  import_id       SERIAL PRIMARY KEY,
  project_id      INT NOT NULL REFERENCES project,
  filename        TEXT NOT NULL,
  content_type    TEXT,
  row_count       INT,
  status          TEXT NOT NULL DEFAULT 'parsing'
                  CHECK (status IN ('parsing','mapped','validated','committed','failed')),
  mapping_json    JSONB,
  validation_json JSONB,
  created_by      INT REFERENCES app_user,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE import_profile (
  profile_id   SERIAL PRIMARY KEY,
  org_id       INT NOT NULL REFERENCES org,
  name         TEXT NOT NULL,
  mapping_json JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

CREATE TABLE schedule_revision (
  revision_id  SERIAL PRIMARY KEY,
  project_id   INT NOT NULL REFERENCES project,
  label        TEXT NOT NULL,
  import_id    INT REFERENCES import,
  committed_by INT REFERENCES app_user,
  committed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  diff_json    JSONB,
  UNIQUE (project_id, label)
);

CREATE TABLE equipment (
  equipment_id   SERIAL PRIMARY KEY,
  project_id     INT NOT NULL REFERENCES project,
  tag            TEXT NOT NULL,
  equipment_type TEXT NOT NULL,
  system         TEXT NOT NULL,
  location_path  TEXT NOT NULL
);

CREATE TABLE design_point (
  design_point_id SERIAL PRIMARY KEY,
  project_id      INT NOT NULL REFERENCES project,
  equipment_id    INT NOT NULL REFERENCES equipment,
  revision_id     INT REFERENCES schedule_revision,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL,
  expected_type   TEXT NOT NULL,
  expected_units  TEXT NOT NULL,
  archived        BOOLEAN NOT NULL DEFAULT false,
  disposition     TEXT CHECK (disposition IS NULL OR disposition IN ('keep_verification','reset_unmapped'))
);

CREATE TABLE gateway (
  gateway_id     SERIAL PRIMARY KEY,
  project_id     INT NOT NULL REFERENCES project,
  label          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'online',
  last_heartbeat TIMESTAMPTZ,
  ot_segment     TEXT,
  sw_version     TEXT,
  ntp_status     TEXT,
  queue_depth    INT NOT NULL DEFAULT 0
);

CREATE TABLE live_device (
  live_device_id  SERIAL PRIMARY KEY,
  gateway_id      INT NOT NULL REFERENCES gateway,
  device_instance INT NOT NULL,
  vendor          TEXT NOT NULL,
  model           TEXT NOT NULL,
  firmware        TEXT NOT NULL
);

CREATE TABLE live_point (
  live_point_id   SERIAL PRIMARY KEY,
  live_device_id  INT NOT NULL REFERENCES live_device,
  object_type     TEXT NOT NULL,
  object_instance INT NOT NULL,
  raw_name        TEXT NOT NULL,
  raw_description TEXT NOT NULL,
  normalized_units TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active',
  last_value_json JSONB,
  last_seen       TIMESTAMPTZ
);

CREATE TABLE mapping (
  mapping_id          SERIAL PRIMARY KEY,
  project_id          INT NOT NULL REFERENCES project,
  design_point_id     INT NOT NULL UNIQUE REFERENCES design_point,
  live_point_id       INT REFERENCES live_point,
  state               TEXT NOT NULL DEFAULT 'unmapped',
  confidence          DOUBLE PRECISION,
  score_breakdown_json JSONB,
  suggested_by        TEXT,
  approved_by         INT REFERENCES app_user,
  approved_at         TIMESTAMPTZ
);

CREATE TABLE match_label (
  label_id     BIGSERIAL PRIMARY KEY,
  project_id   INT NOT NULL REFERENCES project,
  mapping_id   INT REFERENCES mapping,
  feature_json JSONB NOT NULL,
  outcome      TEXT NOT NULL,
  actor_id     INT REFERENCES app_user,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE template (
  template_id    SERIAL PRIMARY KEY,
  org_id         INT NOT NULL REFERENCES org,
  name           TEXT NOT NULL,
  equipment_type TEXT NOT NULL,
  pattern_json   JSONB NOT NULL,
  created_by     INT REFERENCES app_user,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE attachment (
  attachment_id SERIAL PRIMARY KEY,
  project_id    INT NOT NULL REFERENCES project,
  mapping_id    INT REFERENCES mapping,
  sha256        TEXT NOT NULL,
  storage_path  TEXT NOT NULL,
  kind          TEXT NOT NULL,
  created_by    INT REFERENCES app_user,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE focus_session (
  session_id SERIAL PRIMARY KEY,
  project_id INT NOT NULL REFERENCES project,
  mapping_id INT REFERENCES mapping,
  created_by INT REFERENCES app_user,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at   TIMESTAMPTZ
);

CREATE TABLE work_package (
  package_id  SERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES project,
  name        TEXT NOT NULL,
  assignee_id INT REFERENCES app_user,
  status      TEXT NOT NULL DEFAULT 'open',
  due_date    DATE,
  scope_line  TEXT
);

CREATE TABLE work_item (
  package_id INT NOT NULL REFERENCES work_package ON DELETE CASCADE,
  mapping_id INT NOT NULL REFERENCES mapping,
  sequence   INT NOT NULL,
  PRIMARY KEY (package_id, mapping_id)
);

CREATE TABLE verification_event (
  event_id             SERIAL PRIMARY KEY,
  project_id           INT NOT NULL REFERENCES project,
  mapping_id           INT NOT NULL REFERENCES mapping,
  event_type           TEXT NOT NULL,
  actor_id             INT REFERENCES app_user,
  occurred_at          TIMESTAMPTZ NOT NULL,
  recorded_value_json  JSONB,
  reference_value_json JSONB,
  failure_reason       TEXT,
  note                 TEXT,
  offline_captured     BOOLEAN NOT NULL DEFAULT false,
  client_event_uuid    TEXT UNIQUE
);

CREATE TABLE issue (
  issue_id          SERIAL PRIMARY KEY,
  project_id        INT NOT NULL REFERENCES project,
  mapping_id        INT NOT NULL REFERENCES mapping,
  opened_from_event INT REFERENCES verification_event,
  state             TEXT NOT NULL DEFAULT 'open',
  assignee_id       INT REFERENCES app_user,
  opened_at         TIMESTAMPTZ NOT NULL,
  closed_at         TIMESTAMPTZ,
  issue_number      INT,
  UNIQUE (project_id, issue_number)
);

CREATE TABLE ledger_event (
  ledger_seq     BIGSERIAL PRIMARY KEY,
  project_id     INT NOT NULL REFERENCES project,
  event_kind     TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  prev_sha256    TEXT NOT NULL,
  chain_sha256   TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

exports.up = (pgm) => {
  pgm.sql(DDL);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS
      ledger_event, issue, verification_event, work_item, work_package,
      focus_session, attachment, template, match_label, mapping, live_point,
      live_device, gateway, design_point, equipment, schedule_revision,
      import_profile, import, project_member, project, session, app_user, org
    CASCADE;
  `);
};
