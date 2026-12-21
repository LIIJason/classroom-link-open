import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
export const hashToken = (token) => createHash('sha256').update(token).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(password, salt, 64);
  return `${salt}:${key.toString('hex')}`;
}

export async function verifyPassword(password, encoded) {
  const [salt, expected] = encoded.split(':');
  const key = await deriveKey(password, salt, 64);
  return timingSafeEqual(key, Buffer.from(expected, 'hex'));
}

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

export function text(value, label, minimum = 1, maximum = 100) {
  if (typeof value !== 'string' || value.trim().length < minimum || value.trim().length > maximum) {
    throw new HttpError(400, `${label}需要 ${minimum} 至 ${maximum} 个字符`);
  }
  return value.trim();
}

export function passwordValue(password) {
  if(typeof password!=='string' || password.length<8 || password.length>128) {
    throw new HttpError(400,'密码需要 8 至 128 个字符');
  }
  return password;
}

export function credentials(body) {
  const username = text(body.username, '用户名', 3, 64).toLowerCase();
  if (!/^[a-z0-9_.-]+$/.test(username)) throw new HttpError(400, '用户名支持字母、数字、点、横线和下划线');
  return { username, password:passwordValue(body.password) };
}

export function normalizeEmail(value) {
  const email=text(value,'邮箱',5,254).toLowerCase();
  if(!/^[a-z0-9_+.-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email))throw new HttpError(400,'请输入有效邮箱地址');
  return email;
}

export function redactAccountEmails(value) {
  return value.replace(/([a-z0-9_+.-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi, (_, local, domain) => {
    const prefix = local.slice(0, Math.min(2, local.length - 1));
    return prefix + '***@' + domain;
  });
}

export function loginIdentifier(value) {
  if(typeof value==='string' && value.includes('@'))return normalizeEmail(value);
  return credentials({username:value,password:'username-validation-only'}).username;
}

export function findLoginAccount(database, identifier) {
  if(!identifier.includes('@'))return database.prepare('SELECT * FROM users WHERE username=? AND NOT EXISTS(SELECT 1 FROM email_registered_users WHERE user_id=users.id)').get(identifier);
  const accounts=database.prepare('SELECT u.* FROM administrator_emails e JOIN users u ON u.id=e.user_id WHERE e.email=? COLLATE NOCASE LIMIT 2').all(identifier);
  return accounts.length===1?accounts[0]:undefined;
}

export function assertEmailAvailable(database,email,userId='') {
  if(database.prepare('SELECT 1 FROM administrator_emails WHERE email=? COLLATE NOCASE AND user_id<>?').get(email,userId)) {
    throw new HttpError(409,'此邮箱已绑定其他账号，请直接登录或使用其他邮箱');
  }
}

export function sessionHash(request) {
  const token = request.headers.cookie?.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith('classroom_session='))?.slice(18);
  return token ? hashToken(token) : null;
}

export function sessionUser(database, request) {
  const hash = sessionHash(request);
  if (!hash) return null;
  return database.prepare(`
    SELECT u.id, COALESCE(e.email,u.username) AS username, u.name, u.role
    FROM sessions x JOIN users u ON u.id = x.user_id LEFT JOIN administrator_emails e ON e.user_id=u.id
    WHERE x.token_hash = ? AND x.expires_at > ? AND u.active = 1
    AND u.role IN ('platform_admin','teacher')
  `).get(hash, Date.now()) ?? null;
}

export function requireRole(request, ...roles) {
  if (!request.user) throw new HttpError(401, '请先登录');
  if (!roles.includes(request.user.role)) throw new HttpError(403, '当前账号没有此操作权限');
  return request.user;
}

export function revokeAccountSessions(database, userId) {
  for (const table of ['sessions', 'device_admin_sessions', 'email_challenges', 'email_password_resets']) {
    database.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(userId);
  }
}
