import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { assertEmailAvailable, credentials, hashToken, HttpError, newToken, normalizeEmail, text } from './auth.js';
import { EMAIL_CODE_LENGTH, failureGuard, isEmailCode, newEmailCode } from './security.js';

export function emailRegistration(db, mail, security, enabled, verification) {
  const router=Router();
  router.get('/account-registration',(_request,response)=>response.json({emailAvailable:enabled && mail.enabled,verification}));
  router.post('/account-registration/email',async(request,response)=>{
    if(!enabled || !mail.enabled)throw new HttpError(503,'邮箱注册暂不可用');
    const email=normalizeEmail(request.body.email);
    failureGuard(db,['ip:registration:'+hashToken(request.ip),'registration-email:'+hashToken(email)]);
    const id=newToken(),code=newEmailCode();
    db.prepare('INSERT INTO registration_email_challenges VALUES (?,?,?,?)')
      .run(id,email,security.sealEmailCode(id,code),Date.now()+10*60000);
    try {
      await mail.send(email,'教室连接 · 注册验证码',`你的注册验证码是 ${code}，10 分钟内有效。请勿向他人提供验证码。`);
    }catch{
      db.prepare('DELETE FROM registration_email_challenges WHERE id=?').run(id);
      throw new HttpError(502,'注册验证码发送失败，请稍后重试');
    }
    response.json({challenge:id});
  });
  function account(request) {
    if(!enabled || request.body.username !== undefined) return credentials(request.body);
    if(!mail.enabled)throw new HttpError(503,'邮箱注册暂不可用，请联系平台管理员');
    const email=normalizeEmail(request.body.email);
    const {password}=credentials({username:'registration',password:request.body.password});
    const challenge=text(request.body.emailChallenge,'邮箱验证请求',43,43);
    const code=text(request.body.emailCode,'邮箱验证码',EMAIL_CODE_LENGTH,EMAIL_CODE_LENGTH);
    failureGuard(db,['ip:registration-verify:'+hashToken(request.ip),'registration-code:'+hashToken(challenge)]);
    const proof=db.prepare('SELECT code_hash FROM registration_email_challenges WHERE id=? AND email=? AND expires_at>?')
      .get(challenge,email,Date.now());
    if(!proof || !isEmailCode(code) ||
      !timingSafeEqual(Buffer.from(proof.code_hash,'hex'),Buffer.from(security.sealEmailCode(challenge,code),'hex'))) {
      throw new HttpError(403,'邮箱验证码无效或已过期');
    }
    return {username:'account-'+newToken().toLowerCase(),password,email,challenge};
  }
  function attach(account,userId) {
    if(!account.email)return;
    assertEmailAvailable(db,account.email);
    const used=db.prepare('DELETE FROM registration_email_challenges WHERE id=? AND expires_at>?').run(account.challenge,Date.now());
    if(!used.changes)throw new HttpError(410,'邮箱验证码已使用或已过期');
    db.prepare('INSERT INTO administrator_emails VALUES (?,?,?)').run(userId,account.email,Date.now());
    db.prepare('INSERT INTO email_registered_users VALUES (?)').run(userId);
  }
  return {router,account,attach};
}
