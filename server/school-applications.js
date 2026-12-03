import { hashToken, HttpError } from './auth.js';
import { transaction } from './database.js';

const minute = 60_000;
const noticeWindow = 15 * minute;
const retryDelays = [5 * minute, 15 * minute, 30 * minute];
const normalize = value => value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
export const schoolApplicationGroup = (name, region) => hashToken(JSON.stringify([normalize(name), normalize(region)]));

function allowMultiplePendingApplications(db) {
  const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='schools'");
  const originalConstraint = /,\s*UNIQUE\s*\(\s*name\s*,\s*region\s*\)/i;
  if (!originalConstraint.test(definition.get().sql)) return;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    transaction(db, () => {
      const previous = definition.get().sql;
      if (!originalConstraint.test(previous)) return;
      const replacement = previous.replace(originalConstraint, '').replace(/^CREATE TABLE\s+(?:"schools"|schools)\s*\(/i, 'CREATE TABLE schools_pending_migration (');
      if (!replacement.startsWith('CREATE TABLE schools_pending_migration (')) throw new Error('Unexpected schools table definition');
      const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='schools' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
      db.exec(replacement);
      db.exec(`INSERT INTO schools_pending_migration SELECT * FROM schools;
        DROP TABLE schools;
        ALTER TABLE schools_pending_migration RENAME TO schools;
        CREATE UNIQUE INDEX one_approved_school_identity ON schools(name, region) WHERE status='approved';`);
      for (const { sql } of objects) db.exec(sql);
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('School application migration found an invalid reference');
    });
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

export function createSchoolApplications(db, mail, publicOrigin, now = Date.now) {
  allowMultiplePendingApplications(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS school_application_submissions (
      school_id TEXT PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
      school_key TEXT NOT NULL, phone_key TEXT NOT NULL, ip_key TEXT, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS school_application_duplicate ON school_application_submissions(school_key, phone_key);
    CREATE INDEX IF NOT EXISTS school_application_phone_rate ON school_application_submissions(phone_key, created_at);
    CREATE INDEX IF NOT EXISTS school_application_ip_rate ON school_application_submissions(ip_key, created_at);
    CREATE TABLE IF NOT EXISTS school_application_notices (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('first','summary')),
      window_start INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      attempts INTEGER NOT NULL DEFAULT 0,
      claimed_until INTEGER NOT NULL DEFAULT 0,
      sent_at INTEGER,
      UNIQUE(kind, window_start)
    );
    CREATE INDEX IF NOT EXISTS school_application_notice_due ON school_application_notices(due_at) WHERE sent_at IS NULL;
  `);

  const phoneKey = phone => hashToken(phone.replace(/[^\d+]/g, '').replace(/^(?:\+86|0086)(?=1\d{10}$)/, ''));
  const insert = db.prepare('INSERT OR IGNORE INTO school_application_submissions VALUES (?,?,?,?,?)');
  const legacy = db.prepare(`SELECT id,name,region,phone,created_at FROM schools
    WHERE status='pending' AND NOT EXISTS(SELECT 1 FROM school_application_submissions WHERE school_id=schools.id)`).all();
  if (legacy.length) transaction(db, () => {
    for (const row of legacy) insert.run(row.id, schoolApplicationGroup(row.name, row.region), phoneKey(row.phone), null, row.created_at);
  });
  const duplicate = db.prepare(`SELECT 1 FROM school_application_submissions a JOIN schools s ON s.id=a.school_id
    WHERE a.school_key=? AND a.phone_key=? AND s.status='pending' LIMIT 1`);
  const forPhone = db.prepare('SELECT COUNT(*) AS total, MIN(created_at) AS oldest FROM school_application_submissions WHERE phone_key=? AND created_at>?');
  const forIp = db.prepare('SELECT COUNT(*) AS total, MIN(created_at) AS oldest FROM school_application_submissions WHERE ip_key=? AND created_at>?');
  const approvedSchool = db.prepare("SELECT 1 FROM schools WHERE status='approved' AND name=? AND region=?");
  const approvedIdentities = db.prepare("SELECT name,region FROM schools WHERE status='approved'");
  const latestWindow = db.prepare("SELECT window_start FROM school_application_notices WHERE kind='first' ORDER BY window_start DESC LIMIT 1");
  const insertNotice = db.prepare(`INSERT INTO school_application_notices(kind,window_start,due_at) VALUES (?,?,?)
    ON CONFLICT(kind,window_start) DO UPDATE SET count=count+1`);
  const nextNotice = db.prepare(`SELECT * FROM school_application_notices
    WHERE sent_at IS NULL AND due_at<=? AND claimed_until<=? ORDER BY due_at,id LIMIT 1`);
  const claim = db.prepare('UPDATE school_application_notices SET claimed_until=? WHERE id=?');
  const markSent = db.prepare('UPDATE school_application_notices SET sent_at=?, claimed_until=0 WHERE id=?');
  const retry = db.prepare('UPDATE school_application_notices SET attempts=attempts+1, due_at=?, claimed_until=0 WHERE id=?');
  const purge = db.prepare('DELETE FROM school_application_notices WHERE sent_at<? AND window_start<?');
  const recipient = db.prepare(`SELECT e.email FROM users u JOIN administrator_emails e ON e.user_id=u.id
    WHERE u.role='platform_admin' AND u.active=1`);
  const loginUrl = mail.enabled ? new URL('/', publicOrigin).href : '';

  function validate(keys, time) {
    if (approvedSchool.get(keys.name, keys.region)) throw new HttpError(409, '这所学校已开通，请联系本校管理员。');
    if (duplicate.get(keys.school, keys.phone)) return false;
    const phoneWindow = 60 * minute;
    const ipWindow = 10 * minute;
    const phone = forPhone.get(keys.phone, time - phoneWindow);
    const ip = forIp.get(keys.ip, time - ipWindow);
    const until = Math.max(phone.total >= 3 ? phone.oldest + phoneWindow : 0, ip.total >= 10 ? ip.oldest + ipWindow : 0);
    if (until > time) {
      const error = new HttpError(429, `学校申请提交过于频繁，请在 ${Math.ceil((until-time)/minute)} 分钟后再试。`);
      error.retryAfter = Math.ceil((until-time)/1000);
      throw error;
    }
    return true;
  }

  function record(id, keys, time) {
    insert.run(id, keys.school, keys.phone, keys.ip, time);
    if (!mail.enabled) return;
    const window = latestWindow.get()?.window_start;
    if (window !== undefined && time < window + noticeWindow) {
      insertNotice.run('summary', window, window + noticeWindow);
    } else {
      insertNotice.run('first', time, time);
    }
  }

  let inFlight;
  let stopped = false;
  async function deliver() {
    const email = recipient.get()?.email;
    if (!email) return;
    const time = now();
    const job = transaction(db, () => {
      const pending = nextNotice.get(time, time);
      if (pending) claim.run(time + minute, pending.id);
      return pending;
    });
    if (!job) return;
    const heading = job.kind === 'first' ? '有新的学校申请待审核' : `新增 ${job.count} 份学校申请待审核`;
    try {
      await mail.send(email, `教室连接 · ${heading}`, `${heading}。请登录平台，在「学校申请」查看详情。\n\n${loginUrl}`);
    } catch {
      retry.run(now() + retryDelays[Math.min(job.attempts, retryDelays.length - 1)], job.id);
      console.error('School application notification delivery failed');
      return;
    }
    markSent.run(now(), job.id);
    purge.run(time - 7 * 24 * 60 * minute, time - noticeWindow);
  }

  function wake() {
    if (stopped || !mail.enabled || inFlight) return;
    inFlight = deliver().catch(() => console.error('School application notification queue failed'))
      .finally(() => { inFlight = undefined; });
  }
  const timer = mail.enabled ? setInterval(wake, 30_000) : null;
  timer?.unref();
  wake();
  return {
    keys: (name, region, phone, ip) => ({ name, region, school: schoolApplicationGroup(name, region), phone: phoneKey(phone), ip: hashToken(ip ?? '') }),
    assertCanApprove(name, region) {
      const key = schoolApplicationGroup(name, region);
      if (approvedIdentities.all().some(school => schoolApplicationGroup(school.name, school.region) === key)) {
        throw new HttpError(409, '同名同地区的学校已开通，请核对这份申请。');
      }
    },
    validate,
    record,
    wake,
    async close() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
