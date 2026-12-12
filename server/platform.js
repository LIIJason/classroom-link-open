import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { HttpError, requireRole, text, credentials, findLoginAccount, loginIdentifier, hashPassword, verifyPassword, newToken, hashToken, revokeAccountSessions } from './auth.js';
import { transaction } from './database.js';

export function recordAudit(db, actor, school, action, detail) {
  db.prepare('INSERT INTO audit_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), actor.id, actor.username, school?.id ?? null, school?.name ?? null, action, JSON.stringify(detail), Date.now());
}
export function validateWatchLimit(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 1)) {
    throw new HttpError(400, '观看上限须为正整数，或选择不限');
  }
  return value;
}

export function assertClassCapacity(db, schoolId) {
  const school = db.prepare('SELECT max_classes FROM schools WHERE id = ?').get(schoolId);
  const count = db.prepare("SELECT COUNT(*) AS count FROM classrooms WHERE school_id = ? AND status != 'deleted'").get(schoolId).count;
  if (count >= school.max_classes) throw new HttpError(409, '学校班级数量已达限额，请联系平台管理员');
}

export function platformRoutes(db, hub, options) {
  const router = Router();
  const schoolById = id => {
    const school = db.prepare('SELECT * FROM schools WHERE id = ?').get(id);
    if (!school) throw new HttpError(404, '学校不存在');
    return school;
  };
  async function sensitive(request, school) {
    const reason = text(request.body.reason, '操作原因或身份核实依据', 5, 500);
    if (request.body.confirmName !== school.name) throw new HttpError(409, '请输入完整学校名称确认');
    const account = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(request.user.id);
    if (typeof request.body.adminPassword !== 'string' || request.body.adminPassword.length > 128 || !await verifyPassword(request.body.adminPassword, account.password_hash)) throw new HttpError(403, '平台管理员密码不正确');
    if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND active = 1 AND role = 'platform_admin' AND password_hash = ?").get(request.user.id, account.password_hash)) throw new HttpError(403, '管理员登录状态已变更');
    return reason;
  }
  function revokeSchool(id) {
    db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE school_id = ?)').run(id);
    db.prepare("UPDATE messages SET status = 'unknown', audio = NULL WHERE status = 'pending' AND classroom_id IN (SELECT id FROM classrooms WHERE school_id = ?)").run(id);
    db.prepare('DELETE FROM account_links WHERE school_id = ?').run(id);
    db.prepare('DELETE FROM school_admin_invitations WHERE school_id=?').run(id);
    for(const table of ['email_challenges','email_password_resets','mfa_recoveries','device_admin_sessions']) {
      db.prepare(`DELETE FROM ${table} WHERE user_id IN (SELECT id FROM users WHERE school_id=?)`).run(id);
    }
  }
  function deviceCounts(schoolId) {
    return { ...db.prepare(`SELECT COUNT(*) FILTER (WHERE d.status='approved') AS boundDevices,
      COUNT(*) FILTER (WHERE d.status='pending') AS pendingApplications
      FROM devices d JOIN classrooms c ON c.id=d.classroom_id
      WHERE c.school_id=? AND d.status IN ('approved','pending')`).get(schoolId) };
  }

  router.get('/platform/schools', (request, response) => {
    requireRole(request, 'platform_admin');
    const query = typeof request.query.q === 'string' ? request.query.q.trim().slice(0, 100) : '';
    const schools = db.prepare(`SELECT id,name,region,contact,phone,status,lifecycle,closed_at AS closedAt,max_classes AS maxClasses,max_devices AS maxDevices,NULLIF(max_watches,-1) AS maxWatches,created_at AS createdAt FROM schools WHERE instr(name,?) > 0 OR instr(region,?) > 0 ORDER BY created_at DESC`).all(query, query).map(school => {
      const devices = db.prepare("SELECT d.id FROM devices d JOIN classrooms c ON c.id = d.classroom_id WHERE c.school_id = ? AND d.status = 'approved'").all(school.id);
      return { ...school, classroomCount: db.prepare("SELECT COUNT(*) AS count FROM classrooms WHERE school_id = ? AND status != 'deleted'").get(school.id).count, onlineDevices: devices.filter(device => hub.isOnline(device.id)).length, watches: hub.schoolWatchCount(school.id), administrators: db.prepare("SELECT u.id,COALESCE(e.email,u.username) AS username,u.name,u.active FROM users u LEFT JOIN administrator_emails e ON e.user_id=u.id WHERE u.school_id=? AND u.role='school_admin'").all(school.id) };
    });
    response.json({ schools });
  });
  router.get('/platform/schools/:id/unbind-preview', (request, response) => {
    requireRole(request, 'platform_admin');
    const school = schoolById(request.params.id);
    const lifecycle = request.query.action === 'unbind' ? 'closed' : 'active';
    if (school.status !== 'approved' || school.lifecycle !== lifecycle) throw new HttpError(409, '学校状态已变化，请刷新');
    response.set('Cache-Control', 'no-store').json(deviceCounts(school.id));
  });
  router.post('/platform/schools/:id/manage', async (request, response) => {
    const actor = requireRole(request, 'platform_admin');
    let school = schoolById(request.params.id);
    const { action } = request.body;
    if (!['edit','pause','pause-unbind','unbind','resume','limits','close','restore','purge'].includes(action)) throw new HttpError(400, '无效学校操作');
    let reason = text(request.body.reason, '操作原因', 5, 500);
    if (['close','purge'].includes(action)) reason = await sensitive(request, school);
    const pausing = action === 'pause' || action === 'pause-unbind';
    const revokeAccess = pausing || action === 'close' || action === 'purge';
    transaction(db, () => {
      school = schoolById(school.id);
      if (school.status !== 'approved') throw new HttpError(409, '请先审批学校，学校申请不能执行此管理操作');
      if (action === 'edit') {
        if (school.lifecycle === 'closed') throw new HttpError(409, '已注销学校不可修改资料');
        const values = { name: text(request.body.name,'学校名称',2,100), region: text(request.body.region,'所在地区',2,100), contact: text(request.body.contact,'联系人',2,40), phone: text(request.body.phone,'电话',7,32) };
        if (!/^[+\d ()-]+$/.test(values.phone)) throw new HttpError(400, '联系电话格式不正确');
        db.prepare('UPDATE schools SET name=?,region=?,contact=?,phone=? WHERE id=?').run(values.name, values.region, values.contact, values.phone, school.id);
        recordAudit(db, actor, school, action, { reason, before: { name: school.name, region: school.region, contact: school.contact, phone: school.phone }, after: values });
      } else if (action === 'limits') {
        const { maxClasses, maxDevices, maxWatches } = request.body;
        validateWatchLimit(maxWatches);
        if (![maxClasses,maxDevices].every(value => Number.isInteger(value) && value >= 1 && value <= 5000)) throw new HttpError(400, '限额需为1至5000的整数');
        db.prepare('UPDATE schools SET max_classes=?,max_devices=?,max_watches=? WHERE id=?').run(maxClasses,maxDevices,maxWatches??-1,school.id);
        recordAudit(db, actor, school, action, { reason, maxClasses,maxDevices,maxWatches });
      } else {
        if (pausing && school.lifecycle !== 'active' || action === 'resume' && school.lifecycle !== 'paused' || action === 'close' && school.lifecycle !== 'paused') throw new HttpError(409, '学校状态已变化，请刷新；注销前必须先停用');
        if (action === 'restore' && (school.lifecycle !== 'closed' || school.closed_at <= Date.now() - 30*86400000)) throw new HttpError(409, '学校不在30天恢复期内');
        if (action === 'purge' && (school.lifecycle !== 'closed' || school.closed_at > Date.now() - 30*86400000)) throw new HttpError(409, '注销保留期未满30天，暂不能永久删除');
        const detail = { reason };
        if (action === 'pause-unbind' || action === 'unbind') {
          if (action === 'unbind' && school.lifecycle !== 'closed') throw new HttpError(409, '学校状态已变化，请刷新');
          const counts = deviceCounts(school.id);
          const confirmed = request.body.confirmedCounts;
          if (confirmed?.boundDevices !== counts.boundDevices || confirmed?.pendingApplications !== counts.pendingApplications) {
            throw new HttpError(409, '受影响数量已变化或尚未确认，请核对后再次确认');
          }
          db.prepare(`UPDATE devices SET status=CASE status WHEN 'approved' THEN 'replaced' ELSE 'rejected' END
            WHERE classroom_id IN (SELECT id FROM classrooms WHERE school_id=?) AND status IN ('approved','pending')`).run(school.id);
          Object.assign(detail, counts);
        }
        if (action === 'restore' || action === 'unbind') {
          // Expire short-lived authorizations issued while closed.
          db.prepare('DELETE FROM device_admin_sessions WHERE user_id IN (SELECT id FROM users WHERE school_id=?)').run(school.id);
        }
        if (revokeAccess) revokeSchool(school.id);
        if (action === 'purge') {
          db.prepare('DELETE FROM messages WHERE classroom_id IN (SELECT id FROM classrooms WHERE school_id=?)').run(school.id);
          db.prepare('DELETE FROM grants WHERE user_id IN (SELECT id FROM users WHERE school_id=?) OR classroom_id IN (SELECT id FROM classrooms WHERE school_id=?)').run(school.id,school.id);
          db.prepare('DELETE FROM devices WHERE classroom_id IN (SELECT id FROM classrooms WHERE school_id=?)').run(school.id);
          db.prepare('DELETE FROM classrooms WHERE school_id=?').run(school.id);
          db.prepare('DELETE FROM users WHERE school_id=?').run(school.id);
          db.prepare('DELETE FROM schools WHERE id=?').run(school.id);
        } else if (action !== 'unbind') {
          const lifecycle = action === 'resume' ? 'active' : action === 'close' ? 'closed' : 'paused';
          db.prepare('UPDATE schools SET lifecycle=?,closed_at=? WHERE id=?').run(lifecycle, action === 'close' ? Date.now() : null, school.id);
        }
        recordAudit(db, actor, school, action, detail);
      }
    });
    if (revokeAccess || action === 'unbind') hub.invalidateSchool(school.id);
    if (action === 'limits') hub.enforceSchoolLimits(school.id);
    response.json({ ok: true });
  });

  router.post('/platform/schools/:id/account-link', async (request, response) => {
    const actor = requireRole(request, 'platform_admin');
    if(request.body.verified !== true) throw new HttpError(400,'请先核实学校联系人身份及交接授权');
    let school = schoolById(request.params.id);
    const reason = await sensitive(request, school);
    const purpose = request.body.purpose;
    if (!['reset','handover'].includes(purpose)) throw new HttpError(400, '无效账号操作');
    const newAccount = purpose === 'handover' ? loginIdentifier(request.body.username) : null;
    const name = purpose === 'handover' ? text(request.body.name,'新管理员姓名',2,40) : null;
    const unusedHash = purpose === 'handover' ? await hashPassword(newToken()) : null;
    school = schoolById(school.id);
    if (school.status !== 'approved' || school.lifecycle === 'closed') throw new HttpError(409, '学校尚未开通或已注销');
    const token = newToken(), expiresAt = Date.now() + (purpose === 'reset' ? 30*60000 : 24*3600000);
    transaction(db, () => {
      let target;
      if (purpose === 'reset') {
        target = db.prepare("SELECT id,username FROM users WHERE id=? AND school_id=? AND role='school_admin' AND active=1").get(request.body.userId,school.id);
        if (!target) throw new HttpError(404, '在职学校管理员不存在');
        db.prepare('DELETE FROM account_links WHERE user_id=?').run(target.id);
      } else {
        target = findLoginAccount(db,newAccount);
        if (target && (target.school_id !== school.id || target.role !== 'teacher')) throw new HttpError(409, '该账号不能作为本校新管理员');
        if (target && target.name!==name) throw new HttpError(400,'使用已有本校老师账号交接时，姓名须与该账号一致');
        if (!target) {
          if(newAccount.includes('@') || options.emailRegistration)throw new HttpError(400,'请选择已有的本校老师账号');
          target = { id: randomUUID(), username: newAccount };
          db.prepare("INSERT INTO users VALUES (?,?,?,?,'teacher',?,0,?)").run(target.id,target.username,name,unusedHash,school.id,Date.now());
        }
        db.prepare('DELETE FROM account_links WHERE school_id=?').run(school.id);
      }
      db.prepare('INSERT INTO account_links VALUES (?,?,?,?,?)').run(hashToken(token),target.id,school.id,purpose,expiresAt);
      recordAudit(db,actor,school, purpose === 'reset' ? 'password-reset-link' : 'handover-link', { reason, username: target.username, expiresAt });
    });
    response.json({ url: `${options.publicOrigin ?? `http://${request.headers.host}`}/#account-reset/${token}`, expiresAt });
  });
  router.post('/account-links/redeem', async (request, response) => {
    const token = text(request.body.token,'重置标识',40,100);
    const password = credentials({ username:'account', password:request.body.password }).password;
    const hash = await hashPassword(password);
    let invalidated = [];
    let purpose;
    transaction(db, () => {
      const link = db.prepare("SELECT l.*,s.name AS school_name FROM account_links l JOIN schools s ON s.id=l.school_id WHERE token_hash=? AND expires_at>? AND s.status='approved' AND s.lifecycle!='closed'").get(hashToken(token),Date.now());
      if (!link) throw new HttpError(410, '链接已失效、已使用或学校不可用，请联系平台管理员');
      purpose=link.purpose;
      const target = db.prepare('SELECT id,username,role,active FROM users WHERE id=?').get(link.user_id);
      if (link.purpose === 'reset' && (target.role !== 'school_admin' || !target.active)) throw new HttpError(410, '管理员身份已变化，链接已失效');
      if (link.purpose === 'handover') {
        db.prepare('DELETE FROM school_admin_invitations WHERE school_id=?').run(link.school_id);
        invalidated = db.prepare("SELECT id FROM users WHERE school_id=? AND role='school_admin'").all(link.school_id).map(user=>user.id);
        for (const id of invalidated) {
          db.prepare("UPDATE users SET active=0,role='teacher' WHERE id=?").run(id);
          db.prepare('DELETE FROM grants WHERE user_id=?').run(id);
          revokeAccountSessions(db,id);
        }
        db.prepare("UPDATE users SET role='school_admin',active=1 WHERE id=?").run(target.id);
        db.prepare('DELETE FROM account_links WHERE school_id=?').run(link.school_id);
      } else db.prepare('DELETE FROM account_links WHERE user_id=?').run(target.id);
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash,target.id);
      revokeAccountSessions(db,target.id);
      invalidated.push(target.id);
      recordAudit(db,target,{id:link.school_id,name:link.school_name},link.purpose === 'reset' ? 'password-reset-complete' : 'handover-complete', {});
    });
    invalidated.forEach(id=>hub.invalidateUser(id));
    for(const id of invalidated)options.notifyAccount?.(id,...(purpose==='handover'
      ? ['平台已完成学校管理员交接','平台已完成本校管理员交接。若有疑问，请联系平台管理员。']
      : ['密码已重置','你的密码已通过平台管理员签发的重置链接更新。若非本人操作，请联系平台管理员。']));
    response.json({ ok:true });
  });
  router.post('/server-protection/watch-limit', (request,response) => {
    const actor = requireRole(request,'platform_admin');
    const maxWatches = validateWatchLimit(request.body.maxWatches);
    transaction(db, () => {
      db.prepare('INSERT INTO platform_watch_limit VALUES (1,?) ON CONFLICT(id) DO UPDATE SET max_watches=excluded.max_watches').run(maxWatches);
      recordAudit(db, actor, null, 'platform-watch-limit', { maxWatches });
    });
    response.json(hub.protectionStatus());
  });
  router.get(['/platform/audit','/watch-audit'], (request,response) => {
    const watching = request.path === '/watch-audit';
    const actor = requireRole(request,...(watching ? ['platform_admin','school_admin'] : ['platform_admin']));
    const page = Math.max(1,Math.min(100000,Number.parseInt(request.query.page,10)||1));
    const schoolId = actor.schoolId ?? (typeof request.query.schoolId === 'string' ? request.query.schoolId : '');
    const conditions = [watching ? "action IN ('watch-requested','watch-connected','watch-ended')" : "action NOT IN ('watch-requested','watch-connected','watch-ended')"];
    if (schoolId) conditions.push('school_id=?');
    const where = 'WHERE ' + conditions.join(' AND ');
    const values = schoolId ? [schoolId] : [];
    response.json({ page, total:db.prepare(`SELECT COUNT(*) AS n FROM audit_log ${where}`).get(...values).n, records:db.prepare(`SELECT id,actor_name AS actor,school_name AS school,action,detail,created_at AS createdAt FROM audit_log ${where} ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET ?`).all(...values,(page-1)*50) });
  });
  router.get('/announcements', (request,response) => {
    requireRole(request,'platform_admin','school_admin','teacher');
    response.json({ announcements:db.prepare(`SELECT id,title,body,published,updated_at AS updatedAt FROM announcements ${request.user.role === 'platform_admin' ? '' : 'WHERE published=1'} ORDER BY updated_at DESC LIMIT 100`).all() });
  });
  router.post('/platform/announcements', (request,response) => {
    const actor = requireRole(request,'platform_admin');
    const { action,id } = request.body;
    if (action === 'delete') {
      transaction(db,()=>{
        if (!db.prepare('DELETE FROM announcements WHERE id=?').run(typeof id==='string'?id:'').changes) throw new HttpError(404,'公告不存在');
        recordAudit(db,actor,null,'announcement-delete',{id});
      });
    } else if (action === 'save') {
      const title = text(request.body.title,'公告标题',1,100), body=text(request.body.body,'公告内容',1,4000);
      if (typeof request.body.published !== 'boolean') throw new HttpError(400,'请选择发布状态');
      transaction(db,()=>{
        const now=Date.now(), target=id||randomUUID();
        if(id) {
          if(!db.prepare('UPDATE announcements SET title=?,body=?,published=?,updated_at=? WHERE id=?').run(title,body,request.body.published?1:0,now,target).changes) throw new HttpError(404,'公告不存在');
        } else db.prepare('INSERT INTO announcements VALUES (?,?,?,?,?,?)').run(target,title,body,request.body.published?1:0,now,now);
        recordAudit(db,actor,null,'announcement-save',{id:target,title,published:request.body.published});
      });
    } else throw new HttpError(400,'无效公告操作');
    response.json({ok:true});
  });
  return router;
}
