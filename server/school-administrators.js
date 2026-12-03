import { Router } from 'express';
import { HttpError, requireRole, revokeAccountSessions, text } from './auth.js';
import { transaction } from './database.js';
import { recordAudit } from './platform.js';

export function schoolAdministratorRoutes(db, security, mail, hub) {
  const router=Router();
  const accountInSchool=db.prepare('SELECT u.id,COALESCE(e.email,u.username) AS username,u.name,u.active,u.role FROM users u LEFT JOIN administrator_emails e ON e.user_id=u.id WHERE u.id=? AND u.school_id=?');
  const inviteFor=db.prepare(`SELECT i.user_id,a.name AS inviter FROM school_admin_invitations i
    JOIN users a ON a.id=i.invited_by WHERE i.user_id=? AND i.school_id=? AND i.expires_at>?
    AND a.active=1 AND a.role='school_admin' AND a.school_id=i.school_id`);
  const audit=(actor,action,detail)=>recordAudit(db,actor,{id:actor.schoolId,name:actor.schoolName},action,detail);

  router.get('/school/administrators',(request,response)=>{
    const actor=requireRole(request,'school_admin');
    const administrators=db.prepare(`SELECT u.id,COALESCE(e.email,u.username) AS username,u.name,e.user_id IS NOT NULL AS hasEmail
      FROM users u LEFT JOIN administrator_emails e ON e.user_id=u.id WHERE u.school_id=? AND u.role='school_admin' AND u.active=1 ORDER BY u.created_at`).all(actor.schoolId);
    const teachers=db.prepare(`SELECT u.id,COALESCE(e.email,u.username) AS username,u.name FROM users u LEFT JOIN administrator_emails e ON e.user_id=u.id WHERE u.school_id=? AND u.role='teacher' AND u.active=1 ORDER BY u.name`).all(actor.schoolId);
    const invitations=db.prepare(`SELECT u.id,COALESCE(e.email,u.username) AS username,u.name,i.expires_at AS expiresAt FROM school_admin_invitations i
      JOIN users u ON u.id=i.user_id JOIN users a ON a.id=i.invited_by
      LEFT JOIN administrator_emails e ON e.user_id=u.id
      WHERE i.school_id=? AND i.expires_at>? AND u.active=1 AND u.role='teacher' AND a.active=1 AND a.role='school_admin'`).all(actor.schoolId,Date.now());
    const records=db.prepare(`SELECT actor_name AS actor,action,detail,created_at AS createdAt FROM audit_log WHERE school_id=?
      AND (action LIKE 'school-admin-%' OR action IN ('account-email-bound','account-email-changed','email-password-reset-complete','mfa-recovery-complete'))
      ORDER BY created_at DESC LIMIT 30`).all(actor.schoolId);
    response.json({administrators,teachers,invitations,records,actorId:actor.id,emailAvailable:mail.enabled});
  });
  router.get('/school/administrator-invitation',(request,response)=>{
    const actor=requireRole(request,'teacher');
    const invitation=inviteFor.get(actor.id,actor.schoolId,Date.now());
    response.json({invitation:invitation?{inviter:invitation.inviter}:null});
  });
  router.post('/school/administrator-invitation/accept',async(request,response)=>{
    const actor=requireRole(request,'teacher');
    if(!inviteFor.get(actor.id,actor.schoolId,Date.now()))throw new HttpError(404,'管理员邀请已失效');
    await security.reauthenticate(request);
    transaction(db,()=>{
      const invite=inviteFor.get(actor.id,actor.schoolId,Date.now());
      if(!invite)throw new HttpError(404,'管理员邀请已失效');
      db.prepare("UPDATE users SET role='school_admin' WHERE id=? AND role='teacher' AND active=1").run(actor.id);
      db.prepare('DELETE FROM school_admin_invitations WHERE user_id=?').run(actor.id);
      revokeAccountSessions(db,actor.id);
      audit(actor,'school-admin-accepted',{username:actor.username});
    });
    hub.invalidateUser(actor.id);
    mail.notify(actor.id,'已加入学校管理员','你已接受本校管理员邀请。请重新登录，并在账号安全中检查绑定邮箱。');
    response.json({ok:true});
  });
  router.post('/school/administrators/:id/:action',async(request,response)=>{
    const actor=requireRole(request,'school_admin');
    const {id,action}=request.params;
    if(!['invite','cancel','revoke','recover'].includes(action))throw new HttpError(404,'不支持此操作');
    const reason=text(request.body.reason,'操作原因或身份核实依据',5,500);
    if(action==='recover' && request.body.verified!==true)throw new HttpError(400,'请先核实同校管理员的身份和恢复请求');
    await security.reauthenticate(request);
    const target=accountInSchool.get(id,actor.schoolId);
    if(!target?.active || (action!=='revoke' && actor.id===id))throw new HttpError(404,'请选择另一位在职本校账号');
    if(action==='invite' || action==='cancel') {
      if(target.role!=='teacher')throw new HttpError(409,'请选择已获批的本校老师账号');
      transaction(db,()=>{
        if(action==='invite'){
          db.prepare(`INSERT INTO school_admin_invitations VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE
            SET invited_by=excluded.invited_by,expires_at=excluded.expires_at`).run(id,actor.schoolId,actor.id,Date.now()+24*3600000);
        } else {
          if(!db.prepare('DELETE FROM school_admin_invitations WHERE user_id=? AND school_id=?').run(id,actor.schoolId).changes)throw new HttpError(404,'邀请已失效');
          db.prepare('DELETE FROM pending_mfa WHERE user_id=?').run(id);
        }
        audit(actor,'school-admin-'+action,{username:target.username,reason});
      });
      if(action==='invite')mail.notify(id,'学校管理员邀请','本校管理员已邀请你担任管理员。请登录并打开「管理员邀请」查看。');
      return response.json({ok:true});
    }
    if(target.role!=='school_admin')throw new HttpError(404,'在职本校管理员不存在');
    if(action==='recover') {
      if(!await mail.requestReset(id))throw new HttpError(409,'近期已发送重置链接，请先检查邮件');
      audit(actor,'school-admin-recover',{username:target.username,reason});
      return response.json({ok:true});
    }
    transaction(db,()=>{
      const remaining=db.prepare(`SELECT 1 FROM users u WHERE u.id<>?
        AND u.school_id=? AND u.role='school_admin' AND u.active=1`).get(id,actor.schoolId);
      if(!remaining)throw new HttpError(409,'本校至少需要保留一名在职管理员');
      db.prepare("UPDATE users SET role='teacher',active=0 WHERE id=?").run(id);
      db.prepare('DELETE FROM grants WHERE user_id=?').run(id);
      db.prepare('DELETE FROM school_admin_invitations WHERE invited_by=?').run(id);
      db.prepare('DELETE FROM mfa_recoveries WHERE token_hash IN (SELECT token_hash FROM school_mfa_recovery_issuers WHERE issuer_id=?)').run(id);
      revokeAccountSessions(db,id);
      audit(actor,'school-admin-revoke',{username:target.username,reason});
    });
    hub.invalidateUser(id);
    mail.notify(id,'学校管理员权限已撤销','本校已撤销你的管理员权限并停用账号。若有疑问，请联系本校管理员。');
    response.json({ok:true});
  });
  return router;
}
