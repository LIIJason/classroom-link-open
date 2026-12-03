import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { transaction } from './database.js';
import { HttpError, hashPassword, requireRole, text } from './auth.js';

export function teacherRoutes(database, options) {
  const router = Router();
  router.get('/school/invite', async (request, response) => {
    const user = requireRole(request, 'school_admin');
    const school = database.prepare('SELECT invite_token FROM schools WHERE id = ?').get(user.schoolId);
    const origin = options.publicOrigin ?? `http://${request.headers.host}`;
    const url = `${origin}/#join/${school.invite_token}`;
    response.json({ token: school.invite_token, url, qrCode: await QRCode.toDataURL(url, { width: 220, margin: 2 }) });
  });
  router.get('/invites/:token', (request, response) => {
    const school = database.prepare("SELECT name, region FROM schools WHERE invite_token = ? AND status = 'approved' AND lifecycle='active'").get(request.params.token);
    if (!school) throw new HttpError(404, '注册链接无效或学校尚未开通');
    response.json({ school });
  });
  router.post('/teachers/register', async (request, response) => {
    const name = text(request.body.name, '姓名', 2, 40);
    const inviteToken = text(request.body.inviteToken, '学校邀请标识', 10, 100);
    const school = database.prepare("SELECT id FROM schools WHERE invite_token = ? AND status = 'approved' AND lifecycle='active'").get(inviteToken);
    if (!school) throw new HttpError(404, '注册链接无效或学校尚未开通');
    const account=options.registration.account(request,'teacher',inviteToken);
    const {username,password}=account;
    const id = randomUUID();
    const passwordHash = await hashPassword(password);
    transaction(database,()=>{
      if (!database.prepare("SELECT id FROM schools WHERE id=? AND status='approved' AND lifecycle='active'").get(school.id)) throw new HttpError(409,'学校状态已变更');
      database.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, 0, ?)').run(id, username, name, passwordHash, 'teacher', school.id, Date.now());
      options.registration.attach(account,id);
    });
    response.status(201).json({ userId: id });
  });
  router.get('/teachers', (request, response) => {
    const user = requireRole(request, 'school_admin');
    const teachers = database.prepare("SELECT u.id,COALESCE(e.email,u.username) AS username,u.name,u.active FROM users u LEFT JOIN administrator_emails e ON e.user_id=u.id WHERE u.role='teacher' AND u.school_id=? ORDER BY u.created_at DESC").all(user.schoolId);
    const selectGrants = database.prepare('SELECT classroom_id AS id FROM grants WHERE user_id = ?');
    response.json({ teachers: teachers.map((teacher) => ({ ...teacher, classroomIds: selectGrants.all(teacher.id).map((grant) => grant.id) })) });
  });
  router.post('/teachers/:id/authorization', (request, response) => {
    const user = requireRole(request, 'school_admin');
    const { active, classroomIds } = request.body;
    if (typeof active !== 'boolean' || !Array.isArray(classroomIds) || classroomIds.length > 500 || classroomIds.some((id) => typeof id !== 'string')) {
      throw new HttpError(400, '请选择有效的账号状态与班级权限');
    }
    const teacher = database.prepare("SELECT id FROM users WHERE id = ? AND school_id = ? AND role = 'teacher'").get(request.params.id, user.schoolId);
    if (!teacher) throw new HttpError(404, '老师账号不存在');
    const classroomQuery = database.prepare("SELECT id FROM classrooms WHERE id = ? AND school_id = ? AND status != 'deleted'");
    if (classroomIds.some((id) => !classroomQuery.get(id, user.schoolId))) throw new HttpError(400, '授权班级必须属于本校');
    transaction(database, () => {
      database.prepare('DELETE FROM grants WHERE user_id = ?').run(teacher.id);
      const grant = database.prepare('INSERT INTO grants VALUES (?, ?)');
      for (const id of new Set(classroomIds)) grant.run(teacher.id, id);
      database.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, teacher.id);
      if (!active) {
        database.prepare('DELETE FROM sessions WHERE user_id = ?').run(teacher.id);
        database.prepare('DELETE FROM school_admin_invitations WHERE user_id=?').run(teacher.id);
        database.prepare('DELETE FROM pending_mfa WHERE user_id=?').run(teacher.id);
      }
    });
    options.onAuthorizationChanged?.(teacher.id);
    response.json({ ok: true });
  });
  return router;
}

export function authorizedClassroom(database, user, classroomId) {
  if (!user) throw new HttpError(401, '请先登录');
  if (!['school_admin', 'teacher'].includes(user.role)) throw new HttpError(403, '当前账号没有班级访问权限');
  const current=database.prepare("SELECT u.role FROM users u JOIN schools s ON s.id=u.school_id WHERE u.id=? AND u.school_id=? AND u.active=1 AND s.status='approved' AND s.lifecycle='active'").get(user.id,user.schoolId);
  if(!current || current.role!==user.role) throw new HttpError(403,'学校或账号权限已变更，请重新登录');
  const classroom = database.prepare("SELECT id, name, school_id AS schoolId FROM classrooms WHERE id = ? AND school_id = ? AND status = 'active'").get(classroomId, user.schoolId);
  if (!classroom) throw new HttpError(404, '班级不存在');
  if (user.role === 'teacher' && !database.prepare('SELECT 1 FROM grants WHERE user_id = ? AND classroom_id = ?').get(user.id, classroomId)) {
    throw new HttpError(403, '尚未获得该班级授权');
  }
  return classroom;
}
