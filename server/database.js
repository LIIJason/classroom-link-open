import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS schools (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL,
      contact TEXT NOT NULL,
      phone TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
      invite_token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      UNIQUE(name, region)
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('platform_admin','school_admin','teacher')),
      school_id TEXT REFERENCES schools(id),
      active INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_platform_administrator ON users(role) WHERE role='platform_admin';
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS classrooms (
      id TEXT PRIMARY KEY,
      school_id TEXT NOT NULL REFERENCES schools(id),
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(school_id, name)
    );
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
      status TEXT NOT NULL CHECK(status IN ('pending','approved','replaced','rejected')),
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
  const classroomColumns = new Set(database.prepare('PRAGMA table_info(classrooms)').all().map((column) => column.name));
  if (!classroomColumns.has('status')) database.exec("ALTER TABLE classrooms ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','deleted'))");
  if (!classroomColumns.has('deleted_at')) database.exec('ALTER TABLE classrooms ADD COLUMN deleted_at INTEGER');
  if (!classroomColumns.has('deleted_name')) database.exec('ALTER TABLE classrooms ADD COLUMN deleted_name TEXT');
  if (!classroomColumns.has('share_camera')) database.exec('ALTER TABLE classrooms ADD COLUMN share_camera INTEGER CHECK(share_camera IN (0,1))');
  if (!classroomColumns.has('share_microphone')) database.exec('ALTER TABLE classrooms ADD COLUMN share_microphone INTEGER CHECK(share_microphone IN (0,1))');
  if (!classroomColumns.has('allow_calls')) database.exec('ALTER TABLE classrooms ADD COLUMN allow_calls INTEGER NOT NULL DEFAULT 0 CHECK(allow_calls IN (0,1))');
  const schoolColumns = new Set(database.prepare('PRAGMA table_info(schools)').all().map(column => column.name));
  for (const [name, definition] of Object.entries({ lifecycle: "TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','paused','closed'))", closed_at: 'INTEGER', max_classes: 'INTEGER NOT NULL DEFAULT 100', max_devices: 'INTEGER NOT NULL DEFAULT 100', max_watches: 'INTEGER NOT NULL DEFAULT 10' })) {
    if (!schoolColumns.has(name)) database.exec(`ALTER TABLE schools ADD COLUMN ${name} ${definition}`);
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, actor_id TEXT, actor_name TEXT NOT NULL, school_id TEXT, school_name TEXT, action TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS audit_created ON audit_log(created_at);
    CREATE INDEX IF NOT EXISTS audit_school_action_time ON audit_log(school_id,action,created_at);
    CREATE TABLE IF NOT EXISTS platform_watch_limit (
      id INTEGER PRIMARY KEY CHECK(id=1),
      max_watches INTEGER CHECK(max_watches IS NULL OR max_watches>0)
    );
    CREATE TABLE IF NOT EXISTS account_links (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), school_id TEXT NOT NULL REFERENCES schools(id), purpose TEXT NOT NULL CHECK(purpose IN ('reset','handover')), expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS announcements (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_mfa (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, encrypted_secret TEXT NOT NULL, last_counter INTEGER NOT NULL DEFAULT -1);
    CREATE TABLE IF NOT EXISTS pending_mfa (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, encrypted_secret TEXT NOT NULL, password_hash TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mfa_recovery (user_id TEXT REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, PRIMARY KEY(user_id,code_hash));
    CREATE TABLE IF NOT EXISTS verified_sessions (session_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS login_failures (key TEXT PRIMARY KEY, failures INTEGER NOT NULL, updated_at INTEGER NOT NULL, locked_until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS device_reports (device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, received_at INTEGER NOT NULL, report_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS school_update_settings (school_id TEXT PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE, automatic INTEGER NOT NULL DEFAULT 0, start_hour INTEGER NOT NULL DEFAULT 20, end_hour INTEGER NOT NULL DEFAULT 6);
    CREATE TABLE IF NOT EXISTS release_rollouts (version TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, percentage INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS release_rollout_targets (version TEXT PRIMARY KEY REFERENCES release_rollouts(version) ON DELETE CASCADE, device_ids TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS release_device_offers (version TEXT NOT NULL REFERENCES release_rollouts(version) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, offered_at INTEGER NOT NULL, PRIMARY KEY(version,device_id));
    CREATE INDEX IF NOT EXISTS release_offers_device ON release_device_offers(device_id);
    CREATE TABLE IF NOT EXISTS release_device_results (version TEXT NOT NULL REFERENCES release_rollouts(version) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, status TEXT NOT NULL, error TEXT NOT NULL, reported_at INTEGER NOT NULL, PRIMARY KEY(version,device_id));
    CREATE INDEX IF NOT EXISTS release_results_device ON release_device_results(device_id);
    CREATE TABLE IF NOT EXISTS release_device_steps (
      version TEXT NOT NULL, device_id TEXT NOT NULL, downloaded_at INTEGER NOT NULL, installing_at INTEGER,
      prior_microphone INTEGER, prior_camera INTEGER, confirmed_at INTEGER, PRIMARY KEY(version,device_id),
      FOREIGN KEY(version,device_id) REFERENCES release_device_offers(version,device_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS mfa_recoveries (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, password_hash TEXT NOT NULL, encrypted_secret TEXT, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS device_admin_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, password_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS administrator_emails (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, email TEXT NOT NULL, verified_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS account_email_lookup ON administrator_emails(email COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS email_registered_users (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS registration_email_challenges (id TEXT PRIMARY KEY, email TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('school','teacher')), invite_token TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS email_challenges (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, email TEXT NOT NULL, code_hash TEXT NOT NULL, password_hash TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS email_password_resets (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL, password_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS school_admin_invitations (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, school_id TEXT NOT NULL REFERENCES schools(id) ON DELETE CASCADE, invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS school_mfa_recovery_issuers (token_hash TEXT PRIMARY KEY REFERENCES mfa_recoveries(token_hash) ON DELETE CASCADE, issuer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
  `);
  database.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)');
  transaction(database,()=>{
    if(!database.prepare("INSERT OR IGNORE INTO schema_migrations VALUES ('retire-dynamic-code')").run().changes)return;
    database.exec(`DELETE FROM sessions WHERE user_id IN (
      SELECT u.id FROM users u WHERE u.role IN ('platform_admin','school_admin')
      AND (EXISTS(SELECT 1 FROM user_mfa WHERE user_id=u.id) OR EXISTS(SELECT 1 FROM administrator_emails WHERE user_id=u.id))
    ) AND NOT EXISTS(SELECT 1 FROM verified_sessions WHERE session_hash=sessions.token_hash)`);
  });
  return database;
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
