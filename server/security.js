import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HttpError, verifyPassword } from './auth.js';

export const EMAIL_CODE_LENGTH = 6;

export function newEmailCode() {
  return String(randomInt(10 ** EMAIL_CODE_LENGTH)).padStart(EMAIL_CODE_LENGTH, '0');
}

export function isEmailCode(value) {
  return typeof value === 'string' && value.length === EMAIL_CODE_LENGTH && !/[^0-9]/.test(value);
}

export function failureGuard(db, keys) {
  const now=Date.now();
  const existing=keys.map(key=>db.prepare('SELECT * FROM login_failures WHERE key=?').get(key));
  if(existing.some(row=>row?.locked_until>now)) throw new HttpError(429,'尝试次数过多，请15分钟后再试');
  for(let index=0;index<keys.length;index++) {
    const row=existing[index],key=keys[index];
    const failures=row && now-row.updated_at<15*60000 ? row.failures+1 : 1;
    const threshold=key.startsWith('ip:')?20:5;
    db.prepare('INSERT INTO login_failures VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET failures=excluded.failures,updated_at=excluded.updated_at,locked_until=excluded.locked_until').run(key,failures,now,failures>=threshold?now+15*60000:0);
  }
  return {
    success() {for(const key of keys)db.prepare('DELETE FROM login_failures WHERE key=?').run(key);},
  };
}

export function createSecurity(db, databasePath) {
  // Reuse the existing key so outstanding email verification codes remain valid.
  let key=randomBytes(32);
  if(databasePath!==':memory:') {
    const directory=dirname(databasePath);
    const keyFile=join(directory,'email-verification.key');
    mkdirSync(directory,{recursive:true});
    try {writeFileSync(keyFile,key,{mode:0o600,flag:'wx'});}
    catch(error) {if(error.code!=='EEXIST')throw error;}
    key=readFileSync(keyFile);
    if(key.length!==32)throw new Error('账号验证密钥无效');
  }
  async function reauthenticate(request) {
    const account=db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(request.user.id);
    const guard=failureGuard(db,['reauth:'+request.user.id]);
    if(typeof request.body.password!=='string' || request.body.password.length>128 || !account || !await verifyPassword(request.body.password,account.password_hash)) {
      throw new HttpError(403,'账号密码不正确');
    }
    if(!db.prepare(`SELECT 1 FROM users u JOIN sessions x ON x.user_id=u.id
      WHERE u.id=? AND u.active=1 AND u.password_hash=? AND u.role=? AND x.token_hash=? AND x.expires_at>?
      AND u.role IN ('platform_admin','teacher')`).get(account.id,account.password_hash,request.user.role,request.sessionHash,Date.now())) {
      throw new HttpError(403,'账号权限已变化');
    }
    guard.success();
    return account;
  }
  return {reauthenticate,sealEmailCode:(userId,code)=>createHmac('sha256',key).update(`email:${userId}:${code}`).digest('hex')};
}
