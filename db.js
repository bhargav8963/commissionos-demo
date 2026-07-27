'use strict';
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, 'commissionos.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project (
  project_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  site TEXT NOT NULL,
  org_name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_user (
  user_id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL,
  org TEXT
);

CREATE TABLE IF NOT EXISTS equipment (
  equipment_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  tag TEXT NOT NULL,
  equipment_type TEXT NOT NULL,
  system TEXT NOT NULL,
  location_path TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS design_point (
  design_point_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  equipment_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  expected_type TEXT NOT NULL,
  expected_units TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gateway (
  gateway_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  last_heartbeat TEXT,
  ot_segment TEXT,
  sw_version TEXT,
  ntp_status TEXT,
  queue_depth INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS live_device (
  live_device_id INTEGER PRIMARY KEY,
  gateway_id INTEGER NOT NULL,
  device_instance INTEGER NOT NULL,
  vendor TEXT NOT NULL,
  model TEXT NOT NULL,
  firmware TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS live_point (
  live_point_id INTEGER PRIMARY KEY,
  live_device_id INTEGER NOT NULL,
  object_type TEXT NOT NULL,
  object_instance INTEGER NOT NULL,
  raw_name TEXT NOT NULL,
  raw_description TEXT NOT NULL,
  normalized_units TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_value_json TEXT,
  last_seen TEXT
);

CREATE TABLE IF NOT EXISTS mapping (
  mapping_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  design_point_id INTEGER NOT NULL UNIQUE,
  live_point_id INTEGER,
  state TEXT NOT NULL DEFAULT 'unmapped',
  confidence REAL,
  score_breakdown_json TEXT,
  suggested_by TEXT,
  approved_by TEXT,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS work_package (
  package_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  assignee_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  due_date TEXT,
  scope_line TEXT
);

CREATE TABLE IF NOT EXISTS work_item (
  package_id INTEGER NOT NULL,
  mapping_id INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  PRIMARY KEY (package_id, mapping_id)
);

CREATE TABLE IF NOT EXISTS verification_event (
  event_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  mapping_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  actor_id INTEGER,
  occurred_at TEXT NOT NULL,
  recorded_value_json TEXT,
  reference_value_json TEXT,
  failure_reason TEXT,
  note TEXT,
  offline_captured INTEGER NOT NULL DEFAULT 0,
  client_event_uuid TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS issue (
  issue_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  mapping_id INTEGER NOT NULL,
  opened_from_event INTEGER,
  state TEXT NOT NULL DEFAULT 'open',
  assignee_id INTEGER,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  issue_number INTEGER
);

CREATE TABLE IF NOT EXISTS ledger_event (
  ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  event_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  prev_sha256 TEXT NOT NULL,
  chain_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

// Naive column migrations for databases created before a column was added.
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function initSchema() {
  db.exec(SCHEMA);
  ensureColumn('app_user', 'org', 'org TEXT');
  ensureColumn('gateway', 'ot_segment', 'ot_segment TEXT');
  ensureColumn('gateway', 'sw_version', 'sw_version TEXT');
  ensureColumn('gateway', 'ntp_status', 'ntp_status TEXT');
  ensureColumn('gateway', 'queue_depth', 'queue_depth INTEGER NOT NULL DEFAULT 0');
  ensureColumn('work_package', 'due_date', 'due_date TEXT');
  ensureColumn('work_package', 'scope_line', 'scope_line TEXT');
  ensureColumn('issue', 'issue_number', 'issue_number INTEGER');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_issue_number ON issue (issue_number)');
}

module.exports = { db, initSchema, DB_PATH };
