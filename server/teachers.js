import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { transaction } from './database.js';
import { HttpError, hashPassword, hashToken, redactAccountEmails } from './auth.js';
import { failureGuard } from './security.js';

export function teacherRoutes(database, options) {
  const router = Router();
  router.post('/teachers/register', async (request, response) => {
    if (options.verification) await options.verification.protect(request.ip, request.body.verificationToken);
    else failureGuard(database,['ip:teacher-registration:'+hashToken(request.ip)]);
    const { password, confirmPassword } = request.body;
    if (typeof confirmPassword !== 'string' || confirmPassword !== password) {
      throw new HttpError(400, '两次输入的密码不一致');
    }
    const account = options.registration.account(request);
    const name = account.email ? redactAccountEmails(account.email) : account.username;
    const id = randomUUID(), passwordHash = await hashPassword(account.password);
    transaction(database,()=>{
      database.prepare("INSERT INTO users (id,username,name,password_hash,role,active,created_at) VALUES (?,?,?,?,'teacher',1,?)")
        .run(id,account.username,name,passwordHash,Date.now());
      options.registration.attach(account,id);
    });
    response.status(201).json({userId:id});
  });
  return router;
}

export function authorizedClassroom(database, user, classroomId) {
  if (!user) throw new HttpError(401, '请先登录');
  if (user.role!=='teacher') throw new HttpError(403, '当前账号没有班级访问权限');
  const current=database.prepare("SELECT 1 FROM users WHERE id=? AND role='teacher' AND active=1").get(user.id);
  if (!current) throw new HttpError(403,'账号权限已变更，请重新登录');
  const classroom = database.prepare(`SELECT c.id, c.name, c.max_watches AS maxWatches, c.owner_id AS ownerId,
    (p.classroom_id IS NOT NULL) AS pendingTakeover
    FROM classrooms c LEFT JOIN classroom_takeovers p ON p.classroom_id=c.id
    WHERE c.id=? AND c.owner_id IS NOT NULL AND c.status='active'`).get(classroomId);
  if (!classroom) throw new HttpError(404, '班级不存在');
  const granted = classroom.ownerId === user.id ? !classroom.pendingTakeover
    : !!database.prepare('SELECT 1 FROM grants WHERE user_id=? AND classroom_id=?').get(user.id,classroomId);
  if (!granted) throw new HttpError(404,'班级不存在或尚未获得授权');
  return classroom;
}
