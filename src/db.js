'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ensureDataDirs } = require('./config');

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  address TEXT,
  phone TEXT,
  timezone TEXT NOT NULL,
  working_hours_json TEXT NOT NULL DEFAULT '{"start":"09:00","end":"18:00","days":[1,2,3,4,5,6]}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','operator','viewer')),
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS user_locations (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, location_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  ip TEXT NOT NULL,
  at TEXT NOT NULL,
  success INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts(username, ip, at);

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  org_name TEXT NOT NULL,
  inn TEXT,
  address TEXT,
  phone TEXT,
  default_timezone TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'RUB',
  working_hours_json TEXT NOT NULL,
  turnaround_minutes INTEGER NOT NULL DEFAULT 0 CHECK (turnaround_minutes >= 0),
  booking_horizon_days INTEGER NOT NULL DEFAULT 180,
  max_upload_bytes INTEGER NOT NULL DEFAULT 10485760,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS holidays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id INTEGER REFERENCES locations(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE (location_id, date)
);

CREATE TABLE IF NOT EXISTS counters (
  scope TEXT NOT NULL,
  period TEXT NOT NULL,
  next_value INTEGER NOT NULL,
  PRIMARY KEY (scope, period)
);

CREATE TABLE IF NOT EXISTS units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  inventory_no TEXT NOT NULL,
  model TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Прочее',
  serial_no TEXT,
  price_per_day_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_per_day_cents >= 0),
  price_mode TEXT NOT NULL DEFAULT 'day' CHECK (price_mode IN ('day','shift')),
  deposit_cents INTEGER NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','repair','retired')),
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (location_id, inventory_no)
);

CREATE TABLE IF NOT EXISTS unit_components (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unit_id INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1 CHECK (qty > 0),
  required INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_unit_components_unit ON unit_components(unit_id);

CREATE TABLE IF NOT EXISTS unit_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unit_id INTEGER NOT NULL REFERENCES units(id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  at TEXT NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_unit_status_history ON unit_status_history(unit_id, at);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id INTEGER REFERENCES locations(id),
  kind TEXT NOT NULL DEFAULT 'person' CHECK (kind IN ('person','company')),
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  address TEXT,
  note TEXT,
  consent_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clients_phone ON clients(phone);
CREATE INDEX IF NOT EXISTS idx_clients_name ON clients(name);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','issued','returned','closed','cancelled')),
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  actual_return_at TEXT,
  start_local_date TEXT NOT NULL,
  end_local_date TEXT NOT NULL,
  start_local_time TEXT NOT NULL,
  end_local_time TEXT NOT NULL,
  timezone TEXT NOT NULL,
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  deposit_cents INTEGER NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  comment TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cancelled_at TEXT,
  cancel_reason TEXT,
  CHECK (end_at > start_at)
);
CREATE INDEX IF NOT EXISTS idx_bookings_location_start ON bookings(location_id, start_at);
CREATE INDEX IF NOT EXISTS idx_bookings_status_end ON bookings(status, end_at);

CREATE TABLE IF NOT EXISTS booking_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  unit_id INTEGER NOT NULL REFERENCES units(id),
  price_per_day_cents INTEGER NOT NULL,
  price_mode TEXT NOT NULL,
  days INTEGER NOT NULL CHECK (days > 0),
  line_total_cents INTEGER NOT NULL,
  deposit_cents INTEGER NOT NULL,
  UNIQUE (booking_id, unit_id)
);
CREATE INDEX IF NOT EXISTS idx_booking_units_unit ON booking_units(unit_id);

CREATE TABLE IF NOT EXISTS booking_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  at TEXT NOT NULL,
  reason TEXT,
  metadata_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_booking_status_history ON booking_status_history(booking_id, at);

CREATE TABLE IF NOT EXISTS deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  method TEXT NOT NULL CHECK (method IN ('cash','card_offline','transfer','none')),
  status TEXT NOT NULL CHECK (status IN ('planned','held','partially_returned','returned','withheld','cancelled')),
  held_at TEXT,
  settled_at TEXT,
  note TEXT
);

CREATE TABLE IF NOT EXISTS deposit_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deposit_id INTEGER NOT NULL REFERENCES deposits(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('hold','release','withhold','adjust')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  at TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_deposit_tx ON deposit_transactions(deposit_id, at);

CREATE TABLE IF NOT EXISTS damages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  unit_id INTEGER NOT NULL REFERENCES units(id),
  inspection_id INTEGER REFERENCES inspections(id),
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  deposit_covered_cents INTEGER NOT NULL DEFAULT 0 CHECK (deposit_covered_cents >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled','waived')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_damages_period ON damages(created_at);

CREATE TABLE IF NOT EXISTS inspections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('issue','return')),
  at TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  note TEXT,
  signed_name TEXT,
  signed_at TEXT,
  signed_ip TEXT,
  document_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inspections_booking ON inspections(booking_id, kind);

CREATE TABLE IF NOT EXISTS inspection_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inspection_id INTEGER NOT NULL REFERENCES inspections(id) ON DELETE CASCADE,
  booking_unit_id INTEGER NOT NULL REFERENCES booking_units(id) ON DELETE CASCADE,
  condition TEXT NOT NULL DEFAULT 'ok' CHECK (condition IN ('ok','minor','major','missing')),
  checklist_json TEXT NOT NULL DEFAULT '{}',
  note TEXT,
  UNIQUE (inspection_id, booking_unit_id)
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('contract','issue_act','return_act')),
  number TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'final' CHECK (status IN ('draft','final','void')),
  snapshot_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finalized_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_documents_booking ON documents(booking_id, kind);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  unit_id INTEGER REFERENCES units(id),
  booking_id INTEGER REFERENCES bookings(id),
  inspection_id INTEGER REFERENCES inspections(id),
  document_id INTEGER REFERENCES documents(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_sha ON attachments(sha256);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  ip TEXT,
  details_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (key, user_id, endpoint)
);
`;

function openDatabase(config) {
  ensureDataDirs(config);
  const db = new DatabaseSync(config.dbPath);
  try {
    fs.chmodSync(config.dbPath, 0o600);
  } catch {
    /* best effort on platforms/filesystems without POSIX permissions */
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  migrate(db);
  seedDefaults(db, config);
  return db;
}

function migrate(db) {
  db.exec(SCHEMA);
  const clientColumns = db.prepare('PRAGMA table_info(clients)').all();
  if (!clientColumns.some((c) => c.name === 'location_id')) {
    db.exec('ALTER TABLE clients ADD COLUMN location_id INTEGER REFERENCES locations(id)');
    db.exec(
      `UPDATE clients SET location_id = COALESCE(
         (SELECT b.location_id FROM bookings b WHERE b.client_id=clients.id ORDER BY b.id LIMIT 1), 1)
       WHERE location_id IS NULL`,
    );
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_clients_location ON clients(location_id)');
  db.prepare(
    'INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run('version', String(SCHEMA_VERSION));
}

function seedDefaults(db, config) {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const tz = process.env.SMENA_TIMEZONE || 'Europe/Moscow';
  db.prepare(
    `INSERT INTO settings (id, org_name, inn, address, phone, default_timezone, currency,
      working_hours_json, turnaround_minutes, booking_horizon_days, max_upload_bytes, updated_at)
     VALUES (1, ?, NULL, NULL, NULL, ?, 'RUB', ?, 0, 180, 10485760, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run('Прокат «Смена»', tz, JSON.stringify({ start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5, 6] }), now);
  db.prepare(
    `INSERT INTO locations (id, name, address, phone, timezone, working_hours_json, created_at)
     VALUES (1, ?, NULL, NULL, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run('Основная точка', tz, JSON.stringify({ start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5, 6] }), now);
}

function withImmediate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function nextCounter(db, scope, period) {
  const row = db.prepare('SELECT next_value FROM counters WHERE scope=? AND period=?').get(scope, period);
  if (!row) {
    db.prepare('INSERT INTO counters(scope, period, next_value) VALUES (?, ?, 2)').run(scope, period);
    return 1;
  }
  db.prepare('UPDATE counters SET next_value = next_value + 1 WHERE scope=? AND period=?').run(scope, period);
  return row.next_value;
}

function audit(db, { actorId = null, action, entityType, entityId = null, ip = null, details = null, at }) {
  db.prepare(
    `INSERT INTO audit_log(at, actor_id, action, entity_type, entity_id, ip, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    at || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    actorId,
    action,
    entityType,
    entityId === null || entityId === undefined ? null : String(entityId),
    ip,
    details === null || details === undefined ? null : JSON.stringify(details),
  );
}

function getSettings(db) {
  return db.prepare('SELECT * FROM settings WHERE id=1').get();
}

function parseJson(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function backupDatabase(db, config, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(config.dbPath, outPath);
  try {
    fs.chmodSync(outPath, 0o600);
  } catch {
    /* best effort on platforms/filesystems without POSIX permissions */
  }
}

function uploadsBackupDir(dbPath) {
  return dbPath.replace(/\.db$/i, '') + '.uploads';
}

module.exports = {
  SCHEMA_VERSION,
  openDatabase,
  migrate,
  seedDefaults,
  withImmediate,
  nextCounter,
  audit,
  getSettings,
  parseJson,
  backupDatabase,
  uploadsBackupDir,
};
