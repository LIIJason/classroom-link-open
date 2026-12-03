import { Router } from 'express';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { assertEmailAvailable, findLoginAccount, hashPassword, hashToken, HttpError, loginIdentifier, newToken, normalizeEmail, passwordValue, requireRole, revokeAccountSessions, text } from './auth.js';
import { transaction } from './database.js';
import { recordAudit } from './platform.js';
import { failureGuard } from './security.js';

const emailMinutes = 10;
const resetMinutes = 30;
const resetResponse = '如果账号已绑定可用邮箱并可自助找回，平台会发送一次性密码重置链接。';

export function createAccountEmail(db, { send, publicOrigin } = {}) {
  const enabled = typeof send === 'function' && !!publicOrigin;
  const address = id => db.prepare('SELECT email,verified_at AS verifiedAt FROM administrator_emails WHERE user_id=?').get(id);
  function notifyAddress(recipient, subject, body) {
    if (!enabled || !recipient) return;
    Promise.resolve().then(() => send(recipient, '教室连接 · '+subject, body))
      .catch(() => console.error('Account security notification delivery failed'));
  }
  function notify(id, subject, body) { notifyAddress(address(id)?.email, subject, body); }
  const eligible=db.prepare(`SELECT u.id,u.username,u.school_id AS schoolId,u.password_hash,e.email,s.name AS schoolName
    FROM users u JOIN administrator_emails e ON e.user_id=u.id LEFT JOIN schools s ON s.id=u.school_id
    WHERE u.id=? AND u.active=1 AND (u.role='platform_admin' OR (s.status='approved' AND s.lifecycle='active'))`);
  async function requestReset(id) {
    if(!enabled)throw new HttpError(503,'邮箱服务暂未配置');
    const account=eligible.get(id);
    if(!account)throw new HttpError(409,'该账号没有可用的已验证邮箱');
    const token=newToken(),hash=hashToken(token),now=Date.now();
    const created=db.prepare(`INSERT INTO email_password_resets VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      token_hash=excluded.token_hash,email=excluded.email,password_hash=excluded.password_hash,expires_at=excluded.expires_at
      WHERE email_password_resets.expires_at<=? OR email_password_resets.password_hash!=excluded.password_hash`)
      .run(account.id,hash,account.email,account.password_hash,now+resetMinutes*60000,now+(resetMinutes-2)*60000);
    if(!created.changes)return false;
    const url=new URL('/#email-reset/'+token,publicOrigin).href;
    try {
      await send(account.email,'教室连接 · 重置密码',`请在 ${resetMinutes} 分钟内打开一次性链接：\n${url}\n若非本人操作，请忽略此邮件。`);
      recordAudit(db,account,account.schoolId?{id:account.schoolId,name:account.schoolName}:null,'email-password-reset-requested',{});
      return true;
    }catch{
      db.prepare('DELETE FROM email_password_resets WHERE user_id=? AND token_hash=?').run(account.id,hash);
      throw new HttpError(502,'密码重置邮件发送失败');
    }
  }
  return { enabled, address, notify, notifyAddress, send, requestReset };
}

export function accountEmailRoutes(db, mail, security, hub) {
  const router = Router();
  const user = request => requireRole(request,'platform_admin','school_admin','teacher');
  const audit = (actor, action) => recordAudit(db,actor,actor.schoolId ? {id:actor.schoolId,name:actor.schoolName} : null,action,{});
  function requireMail() {
    if (!mail.enabled) throw new HttpError(503,'管理员邮箱服务暂未配置');
  }
  router.get('/security/email',(request,response)=>{
    const actor=user(request);
    response.json({available:mail.enabled,email:mail.address(actor.id)?.email??null});
  });
  router.post('/security/email/send',async(request,response)=>{
    const actor=user(request);
    requireMail();
    const email=normalizeEmail(request.body.email);
    failureGuard(db,['email-send:'+actor.id]);
    const account=await security.reauthenticate(request);
    assertEmailAvailable(db,email,actor.id);
    const code=String(randomInt(0,100000000)).padStart(8,'0');
    const hash=security.sealEmailCode(actor.id,code);
    db.prepare(`INSERT INTO email_challenges VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      email=excluded.email,code_hash=excluded.code_hash,password_hash=excluded.password_hash,session_hash=excluded.session_hash,expires_at=excluded.expires_at`)
      .run(actor.id,email,hash,account.password_hash,request.sessionHash,Date.now()+emailMinutes*60000);
    try {
      await mail.send(email,'教室连接 · 验证邮箱',`你的邮箱验证码是 ${code}，${emailMinutes} 分钟内有效。请勿向他人提供验证码。`);
    } catch {
      db.prepare('DELETE FROM email_challenges WHERE user_id=? AND code_hash=?').run(actor.id,hash);
      throw new HttpError(502,'验证码发送失败，请稍后重试');
    }
    response.json({ok:true});
  });
  router.post('/security/email/confirm',(request,response)=>{
    const actor=user(request);
    requireMail();
    const guard=failureGuard(db,['email-confirm:'+actor.id]);
    const pending=db.prepare(`SELECT c.* FROM email_challenges c JOIN users u ON u.id=c.user_id
      WHERE c.user_id=? AND c.session_hash=? AND c.password_hash=u.password_hash AND c.expires_at>?`).get(actor.id,request.sessionHash,Date.now());
    const code=request.body.code;
    if(!pending || typeof code!=='string' || !/^\d{8}$/.test(code)
      || !timingSafeEqual(Buffer.from(pending.code_hash,'hex'),Buffer.from(security.sealEmailCode(actor.id,code),'hex'))) {
      throw new HttpError(403,'邮箱验证码无效或已过期');
    }
    const previous=mail.address(actor.id)?.email;
    transaction(db,()=>{
      assertEmailAvailable(db,pending.email,actor.id);
      db.prepare('INSERT INTO administrator_emails VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,verified_at=excluded.verified_at')
        .run(actor.id,pending.email,Date.now());
      db.prepare('DELETE FROM email_challenges WHERE user_id=?').run(actor.id);
      db.prepare('DELETE FROM email_password_resets WHERE user_id=?').run(actor.id);
      audit(actor,previous?'account-email-changed':'account-email-bound');
    });
    guard.success();
    if(previous && previous.toLowerCase()!==pending.email.toLowerCase())mail.notifyAddress(previous,'账号邮箱已更换','你的账号换绑了邮箱。若非本人操作，请立即联系学校或平台管理员。');
    mail.notify(actor.id,'账号邮箱已验证','该邮箱已用于你的教室连接账号。若非本人操作，请联系学校或平台管理员。');
    response.json({email:pending.email});
  });
  router.post('/password-reset/request',(request,response)=>{
    requireMail();
    const identifier=loginIdentifier(request.body.username);
    const login=findLoginAccount(db,identifier);
    failureGuard(db,['ip:email-reset:'+hashToken(request.ip)]);
    try {failureGuard(db,['reset-account:'+hashToken(login?.username??identifier)]);}
    catch(error) {
      if(error.status!==429)throw error;
      return response.json({message:resetResponse});
    }
    if(login)mail.requestReset(login.id).catch(error=>{
      if(error.status!==409)console.error('Account password reset email delivery failed');
    });
    response.json({message:resetResponse});
  });
  const resetTarget=db.prepare(`SELECT l.*,u.username,u.role,u.school_id AS schoolId,s.name AS schoolName
    FROM email_password_resets l JOIN users u ON u.id=l.user_id
    JOIN administrator_emails e ON e.user_id=l.user_id LEFT JOIN schools s ON s.id=u.school_id
    WHERE l.token_hash=? AND l.expires_at>? AND l.password_hash=u.password_hash AND l.email=e.email AND u.active=1
    AND (u.role='platform_admin' OR (s.status='approved' AND s.lifecycle='active'))`);
  router.post('/password-reset/complete',async(request,response)=>{
    const token=text(request.body.token,'重置标识',43,43);
    if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new HttpError(410,'重置链接无效或已过期');
    const hash=hashToken(token);
    const initial=resetTarget.get(hash,Date.now());
    if(!initial)throw new HttpError(410,'重置链接无效或已过期');
    const password=passwordValue(request.body.password);
    const encoded=await hashPassword(password);
    const target=transaction(db,()=>{
      const account=resetTarget.get(hash,Date.now());
      if(!account || account.role!==initial.role)throw new HttpError(410,'重置链接无效、已使用或已过期');
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(encoded,account.user_id);
      db.prepare('DELETE FROM login_failures WHERE key=?').run('account:'+hashToken(account.username));
      revokeAccountSessions(db,account.user_id);
      audit({...account,id:account.user_id},'email-password-reset-complete');
      return account;
    });
    hub.invalidateUser(target.user_id);
    mail.notify(target.user_id,'密码已重置','你的密码已通过邮箱重置，旧会话已失效。若非本人操作，请立即联系学校或平台管理员。');
    response.json({ok:true});
  });
  return router;
}
