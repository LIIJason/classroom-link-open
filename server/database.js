import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const userDefinition = `(
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('platform_admin','teacher')),
  active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
)`;

const classroomDefinition = `(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','deleted')),
  deleted_at INTEGER,
  deleted_name TEXT,
  share_camera INTEGER CHECK(share_camera IN (0,1)),
  share_microphone INTEGER CHECK(share_microphone IN (0,1)),
  allow_calls INTEGER NOT NULL DEFAULT 1 CHECK(allow_calls IN (0,1)),
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  max_watches INTEGER NOT NULL DEFAULT 10 CHECK(max_watches=-1 OR max_watches>0)
)`;

export const DATABASE_PATH = '.data/first/classroom.sqlite';
const APPLICATION_ID = 1129073873;
const SCHEMA_VERSION = 4;
const cancelledAttempts = `
  CREATE TABLE IF NOT EXISTS release_cancelled_attempts (
    version TEXT NOT NULL, device_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    PRIMARY KEY(version,device_id,attempt_id),
    FOREIGN KEY(version,device_id) REFERENCES release_device_offers(version,device_id) ON DELETE CASCADE
  ) WITHOUT ROWID;`;

export function assertFirstEditionDatabase(database) {
  const version = database.prepare('PRAGMA user_version').get().user_version;
  if (database.prepare('PRAGMA application_id').get().application_id!==APPLICATION_ID ||
      ![1, 2, 3, SCHEMA_VERSION].includes(version)) {
    throw new Error('此数据库不属于教室连接首版。请让 DATABASE_PATH 指向新的数据库文件。');
  }
  return version;
}

export function upgradeFirstEditionDatabase(database) {
  // Several v1 releases added tables without advancing user_version.
  // Reuse the idempotent schema inside the caller's transaction, preserving existing rows.
  const version=assertFirstEditionDatabase(database);
  if (version===SCHEMA_VERSION) return;
  if (version===1) initializeDatabase(database);
  if (!database.prepare('PRAGMA table_info(release_device_steps)').all().some(column=>column.name==='attempt_id')) {
    database.exec('ALTER TABLE release_device_steps ADD COLUMN attempt_id TEXT');
  }
  database.exec(cancelledAttempts);
  database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    transaction(database,()=>{
      const hasObjects=database.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (hasObjects) upgradeFirstEditionDatabase(database);
      else initializeDatabase(database);
    });
    database.exec('PRAGMA journal_mode=WAL');
    return database;
  } catch(error) {
    database.close();
    throw error;
  }
}

function initializeDatabase(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS users ${userDefinition};
    CREATE UNIQUE INDEX IF NOT EXISTS one_platform_administrator ON users(role) WHERE role='platform_admin';
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS classrooms ${classroomDefinition};
    CREATE TABLE IF NOT EXISTS grants (
      user_id TEXT NOT NULL REFERENCES users(id),
      classroom_id TEXT NOT NULL REFERENCES classrooms(id),
      PRIMARY KEY(user_id, classroom_id)
    );
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      classroom_id TEXT NOT NULL REFERENCES classrooms(id),
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('approved','replaced')),
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_device_per_class ON devices(classroom_id) WHERE status = 'approved';
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      classroom_id TEXT NOT NULL REFERENCES classrooms(id),
      device_id TEXT NOT NULL REFERENCES devices(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      client_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      audio BLOB,
      mime TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(user_id, client_key)
    );
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, actor_id TEXT, actor_name TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS audit_created ON audit_log(created_at);
    CREATE INDEX IF NOT EXISTS classroom_owner ON classrooms(owner_id);
    CREATE TABLE IF NOT EXISTS classroom_join_requests (
      classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
      requested_at INTEGER NOT NULL,
      PRIMARY KEY(classroom_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS classroom_join_request_user ON classroom_join_requests(user_id);
    CREATE TABLE IF NOT EXISTS classroom_transfers (
      id TEXT PRIMARY KEY,
      classroom_id TEXT NOT NULL UNIQUE REFERENCES classrooms(id) ON DELETE CASCADE,
      from_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      keep_members INTEGER NOT NULL CHECK(keep_members IN (0,1)),
      keep_former INTEGER NOT NULL CHECK(keep_former IN (0,1)),
      requested_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS classroom_transfer_recipient ON classroom_transfers(to_user);
    CREATE TABLE IF NOT EXISTS classroom_takeovers (
      classroom_id TEXT PRIMARY KEY REFERENCES classrooms(id) ON DELETE CASCADE,
      former_owner_id TEXT NOT NULL REFERENCES users(id),
      requested_at INTEGER NOT NULL,
      reclaimed INTEGER NOT NULL DEFAULT 0 CHECK(reclaimed IN (0,1)),
      transfer_id TEXT UNIQUE REFERENCES classroom_transfers(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS classroom_invitations (
      classroom_id TEXT PRIMARY KEY REFERENCES classrooms(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_pairings (
      proof_hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, device_name TEXT NOT NULL,
      expires_at INTEGER NOT NULL, teacher_id TEXT REFERENCES users(id) ON DELETE SET NULL, classroom_name TEXT,
      classroom_id TEXT REFERENCES classrooms(id) ON DELETE SET NULL,
      target_classroom_id TEXT REFERENCES classrooms(id) ON DELETE CASCADE, replaces_device_id TEXT
    );
    CREATE INDEX IF NOT EXISTS device_pairings_expiry ON device_pairings(expires_at);
    CREATE TABLE IF NOT EXISTS platform_watch_limit (
      id INTEGER PRIMARY KEY CHECK(id=1),
      max_watches INTEGER CHECK(max_watches IS NULL OR max_watches>0)
    );
    CREATE TABLE IF NOT EXISTS platform_relay_watch_limit (
      id INTEGER PRIMARY KEY CHECK(id=1),
      max_watches INTEGER CHECK(max_watches IS NULL OR max_watches>=0)
    );
    CREATE TABLE IF NOT EXISTS announcements (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS login_failures (key TEXT PRIMARY KEY, failures INTEGER NOT NULL, updated_at INTEGER NOT NULL, locked_until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS device_reports (device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, received_at INTEGER NOT NULL, report_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS release_rollouts (version TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, percentage INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS release_rollout_windows (
      version TEXT PRIMARY KEY REFERENCES release_rollouts(version) ON DELETE CASCADE,
      start_hour INTEGER NOT NULL CHECK(start_hour BETWEEN 0 AND 23),
      end_hour INTEGER NOT NULL CHECK(end_hour BETWEEN 0 AND 23 AND end_hour<>start_hour)
    );
    CREATE TABLE IF NOT EXISTS release_rollout_targets (version TEXT PRIMARY KEY REFERENCES release_rollouts(version) ON DELETE CASCADE, device_ids TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS release_device_offers (version TEXT NOT NULL REFERENCES release_rollouts(version) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, offered_at INTEGER NOT NULL, PRIMARY KEY(version,device_id));
    CREATE INDEX IF NOT EXISTS release_offers_device ON release_device_offers(device_id);
    ${cancelledAttempts}
    CREATE TABLE IF NOT EXISTS release_device_results (version TEXT NOT NULL REFERENCES release_rollouts(version) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, status TEXT NOT NULL, error TEXT NOT NULL, reported_at INTEGER NOT NULL, PRIMARY KEY(version,device_id));
    CREATE INDEX IF NOT EXISTS release_results_device ON release_device_results(device_id);
    CREATE TABLE IF NOT EXISTS release_device_steps (
      version TEXT NOT NULL, device_id TEXT NOT NULL, downloaded_at INTEGER NOT NULL, installing_at INTEGER,
      prior_microphone INTEGER, prior_camera INTEGER, confirmed_at INTEGER, attempt_id TEXT, PRIMARY KEY(version,device_id),
      FOREIGN KEY(version,device_id) REFERENCES release_device_offers(version,device_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS device_admin_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, password_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS administrator_emails (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, email TEXT NOT NULL, verified_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS account_email_lookup ON administrator_emails(email COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS email_registered_users (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS registration_email_challenges (id TEXT PRIMARY KEY, email TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS email_challenges (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, email TEXT NOT NULL, code_hash TEXT NOT NULL, password_hash TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS email_password_resets (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL, password_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    INSERT OR IGNORE INTO classroom_takeovers (classroom_id,former_owner_id,requested_at)
      SELECT c.id,u.id,CAST(strftime('%s','now') AS INTEGER)*1000 FROM classrooms c
      JOIN users u ON u.id=c.owner_id WHERE c.status='active' AND u.role='teacher' AND u.active=0;
    PRAGMA application_id = ${APPLICATION_ID};
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);
}

export function transaction(database, operation) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
