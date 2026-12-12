import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase, transaction } from './database.js';
import { HttpError, credentials, findLoginAccount, loginIdentifier, hashPassword, hashToken, newToken, passwordValue, requireRole, sessionUser, text, verifyPassword } from './auth.js';
import { teacherRoutes } from './teachers.js';
import { authenticatedDevice, deviceRoutes } from './devices.js';
import { createRealtimeHub } from './realtime.js';
import { messageRoutes } from './messages.js';
import { classroomRoutes } from './classrooms.js';
import { createCapacityLab } from './capacity-lab.js';
import { operationsStatus } from './operations.js';
import { platformRoutes, recordAudit, assertClassCapacity } from './platform.js';
import { createSecurity, failureGuard } from './security.js';
import { diagnosticsRoutes } from './diagnostics.js';
import { releasesRoutes } from './releases.js';
import { accountEmailRoutes, createAccountEmail } from './account-email.js';
import { schoolAdministratorRoutes } from './school-administrators.js';
import { emailRegistration } from './email-registration.js';
import { createSchoolApplications, schoolApplicationGroup } from './school-applications.js';

export async function createApplication(options = {}) {
  const database = openDatabase(options.databasePath ?? '.data/classroom.sqlite');
  if (!database.prepare("SELECT id FROM users WHERE role = 'platform_admin'").get()) {
    try {
      const account = credentials({ username: options.adminUsername, password: options.adminPassword });
      database.prepare("INSERT INTO users VALUES (?, ?, ?, ?, ?, NULL, 1, ?) ON CONFLICT(role) WHERE role='platform_admin' DO NOTHING").run(
        randomUUID(), account.username, '平台管理员', await hashPassword(account.password), 'platform_admin', Date.now(),
      );
    } catch (error) {
      database.close();
      throw new Error(`首次启动需要设置 ADMIN_USERNAME 和至少 8 个字符的 ADMIN_PASSWORD。${error.message}`);
    }
  }

  const app = express();
  app.set('trust proxy', options.trustProxy ?? false);
  const server = createServer(app);
  const hub = createRealtimeHub(server, database, options);
  const mail = createAccountEmail(database,{send:options.sendAccountMail,publicOrigin:options.publicOrigin});
  const schoolApplications = createSchoolApplications(database, mail, options.publicOrigin);
  const security = createSecurity(database,options.databasePath);
  const registration=emailRegistration(database,mail,security,Boolean(options.emailRegistration));
  app.disable('x-powered-by');
  const limits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of limits) if (entry.until < now) limits.delete(key);
    database.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    database.prepare('DELETE FROM login_failures WHERE updated_at < ?').run(now-2*86400000);
    database.prepare('DELETE FROM pending_mfa WHERE expires_at < ?').run(now);
    database.prepare('DELETE FROM device_admin_sessions WHERE expires_at < ?').run(now);
    for (const table of ['email_challenges','email_password_resets','school_admin_invitations','mfa_recoveries','registration_email_challenges']) {
      database.prepare(`DELETE FROM ${table} WHERE expires_at < ?`).run(now);
    }
  }, 60_000);
  cleanup.unref();

  app.use((request, response, next) => {
    response.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'",
    });
    next();
  });
  app.use('/api', (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    request.user = sessionUser(database, request);
    const sessionToken=request.headers.cookie?.split(';').map(value=>value.trim()).find(value=>value.startsWith('classroom_session='))?.slice(18);
    request.sessionHash=sessionToken?hashToken(sessionToken):null;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const origin = options.publicOrigin ?? `${options.secureCookies ? 'https' : 'http'}://${request.headers.host}`;
      if (request.headers['x-classroom-request'] !== '1' || (request.headers.origin && request.headers.origin !== origin)) {
        return next(new HttpError(403, '请求来源校验失败'));
      }
    }
    let key = request.user ? `user:${request.user.id}` : `ip:${request.ip}`;
    if (request.headers.authorization) {
      try { key = `device:${authenticatedDevice(database, request, { allowClosed: true }).id}`; } catch { /* 无效设备凭据使用来源地址限流。 */ }
    }
    if (request.path === '/devices/admin-authorize') key = `admin-authorization:${key}`;
    if (request.path.startsWith('/platform/') && request.method === 'POST') {
      // Authentication-sensitive platform operations have a separate, tighter window.
      key = `platform-management:${key}`;
    }
    const entry = limits.get(key) ?? { count: 0, until: Date.now() + 60_000 };
    if (entry.until < Date.now()) { entry.count = 0; entry.until = Date.now() + 60_000; }
    entry.count++;
    limits.set(key, entry);
    if (entry.count > (key.startsWith('admin-authorization:') ? 10 : key.startsWith('platform-management:') ? 60 : key.startsWith('ip:') ? 180 : 600)) return next(new HttpError(429, '操作过于频繁，请稍后再试'));
    next();
  });
  app.use(express.json({ limit: '64kb' }));
  app.use('/api', (request,response,next)=>{
    if(request.method==='POST' && request.user?.role==='platform_admin' && (request.path.startsWith('/platform/') || request.path.startsWith('/school-applications/'))) {
      response.on('finish',()=>{
        if(response.statusCode>=400) {
          try {recordAudit(database,request.user,null,'operation-failed',{path:request.path,status:response.statusCode});} catch {console.error('Audit record failed');}
        }
      });
    }
    next();
  });
  app.use('/api', (request, _response, next) => {
    const binaryMessage = /^\/classrooms\/[^/]+\/messages\/(?:voice|image)\/?$/i.test(request.path);
    if (request.method === 'POST' && !binaryMessage && (!request.is('application/json') || !request.body || Array.isArray(request.body))) return next(new HttpError(400, '请提交有效的 JSON 请求数据'));
    next();
  });

  app.get('/api/health', (_request, response) => response.json({ ok: true }));
  app.get('/api/server-protection', (request, response) => {
    requireRole(request, 'platform_admin');
    response.json(hub.protectionStatus());
  });
  app.get('/api/operations', async (request, response) => {
    requireRole(request, 'platform_admin');
    response.json(await operationsStatus(options.loadGuard?.directory));
  });
  app.get('/api/me', (request, response) => {
    if (!request.user) throw new HttpError(401, '请先登录');
    response.json({ user: request.user });
  });
  const cookieOptions = { httpOnly: true, secure: !!options.secureCookies, sameSite: 'strict', path: '/', maxAge: 12 * 60 * 60 * 1000 };
  app.post('/api/login', async (request, response) => {
    const identifier=loginIdentifier(request.body.username);
    let account=findLoginAccount(database,identifier);
    const guard=failureGuard(database,['account:'+hashToken(account?.username??identifier),'ip:'+hashToken(request.ip)]);
    const password=passwordValue(request.body.password);
    const fallback = '00000000000000000000000000000000:' + '00'.repeat(64);
    const suppliedHash=account?.password_hash;
    const valid=await verifyPassword(password,suppliedHash??fallback);
    if(!valid || !account)throw new HttpError(401,'账号或密码错误');
    account=findLoginAccount(database,identifier);
    if(account?.password_hash!==suppliedHash)account=null;
    if(!account) throw new HttpError(401,'账号状态已变化，请重新登录');
    const school = account.school_id && database.prepare('SELECT status,lifecycle FROM schools WHERE id = ?').get(account.school_id);
    if (!account.active || (school && (school.status !== 'approved' || school.lifecycle !== 'active'))) throw new HttpError(403, '账号或所属学校尚未获批或已停用，请联系管理员');
    const token = newToken();
    const expires = Date.now() + cookieOptions.maxAge;
    database.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hashToken(token), account.id, expires);
    guard.success();
    response.cookie('classroom_session', token, cookieOptions);
    const user = { id: account.id, name: account.name, username:mail.address(account.id)?.email??account.username, role: account.role, schoolId: account.school_id };
    response.json({ user });
  });
  app.post('/api/logout', (request, response) => {
    const token = request.headers.cookie?.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith('classroom_session='))?.slice(18);
    if (token) database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    if (request.user) hub.invalidateUser(request.user.id);
    response.clearCookie('classroom_session', cookieOptions).json({ ok: true });
  });

  app.post('/api/school-applications', async (request, response) => {
    const body = request.body;
    const schoolName = text(body.schoolName, '学校名称', 2, 100);
    const region = text(body.region, '所在地区', 2, 100);
    const contact = text(body.contact, '联系人', 2, 40);
    const phone = text(body.phone, '联系电话', 7, 32);
    if (!/^\+?[\d ()-]+$/.test(phone) || phone.replace(/\D/g, '').length < 7) throw new HttpError(400, '请填写有效的联系电话');
    const account=registration.account(request,'school');
    const {username,password}=account;
    const keys = schoolApplications.keys(schoolName, region, phone, request.ip);
    const duplicateResponse = () => response.json({ message: '同一学校和联系电话已有待审核申请，请等待平台管理员审核。' });
    if (!schoolApplications.validate(keys, Date.now())) return duplicateResponse();
    const passwordHash = await hashPassword(password);
    const schoolId = randomUUID();
    const created = transaction(database, () => {
      const time = Date.now();
      if (!schoolApplications.validate(keys, time)) return false;
      database.prepare('INSERT INTO schools (id,name,region,contact,phone,status,invite_token,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(schoolId, schoolName, region, contact, phone, 'pending', newToken(), time);
      const userId=randomUUID();
      database.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, 0, ?)').run(userId, username, contact, passwordHash, 'school_admin', schoolId, Date.now());
      registration.attach(account,userId);
      schoolApplications.record(schoolId, keys, time);
      return true;
    });
    if (!created) return duplicateResponse();
    schoolApplications.wake();
    response.status(201).json({ schoolId, message: '申请已提交，请等待平台管理员审核' });
  });
  app.get('/api/school-applications', (request, response) => {
    requireRole(request, 'platform_admin');
    const schools = database.prepare("SELECT id, name, region, contact, phone, status, created_at AS createdAt FROM schools WHERE lifecycle != 'closed' ORDER BY created_at DESC").all();
    response.json({ schools: schools.map(school => ({...school, applicationGroup: schoolApplicationGroup(school.name, school.region)})) });
  });
  app.post('/api/school-applications/:id/decision', (request, response) => {
    requireRole(request, 'platform_admin');
    const decision = request.body.decision;
    if (!['approved', 'rejected'].includes(decision)) throw new HttpError(400, '无效的审核结果');
    transaction(database, () => {
      const school = database.prepare("SELECT id,name,region FROM schools WHERE id=? AND status='pending'").get(request.params.id);
      if (!school) throw new HttpError(409, '申请不存在或已经完成审核');
      if (decision === 'approved') schoolApplications.assertCanApprove(school.name, school.region);
      const result = database.prepare("UPDATE schools SET status = ? WHERE id = ? AND status = 'pending'").run(decision, request.params.id);
      if (!result.changes) throw new HttpError(409, '申请不存在或已经完成审核');
      database.prepare("UPDATE users SET active = ? WHERE school_id = ? AND role = 'school_admin'").run(decision === 'approved' ? 1 : 0, request.params.id);
      recordAudit(database,request.user,school,`school-${decision}`,{});
    });
    response.json({ ok: true });
  });
  app.get('/api/classrooms', (request, response) => {
    const user = requireRole(request, 'school_admin', 'teacher');
    const adminFields=user.role==='school_admin'?`,d.name AS deviceName, c.share_camera AS shareCamera, c.share_microphone AS shareMicrophone,
      c.allow_calls AS allowCalls, (SELECT json_extract(report_json,'$.version') FROM device_reports WHERE device_id=d.id) AS version,
      (SELECT COUNT(*) FROM grants g JOIN users u ON u.id=g.user_id WHERE g.classroom_id=c.id AND u.active=1 AND u.role='teacher') AS teacherCount`:'';
    const classrooms = database.prepare(`SELECT c.id, c.name, c.status, d.id AS deviceId ${adminFields} FROM classrooms c
      LEFT JOIN devices d ON d.classroom_id = c.id AND d.status = 'approved'
      WHERE c.school_id = ? AND c.status != 'deleted' AND (? = 'school_admin' OR (c.status = 'active' AND EXISTS (SELECT 1 FROM grants g WHERE g.classroom_id = c.id AND g.user_id = ?)))
      ORDER BY c.name`).all(user.schoolId, user.role, user.id);
    response.json({ classrooms: classrooms.map((classroom) => ({ ...classroom, online: !!classroom.deviceId && hub.isOnline(classroom.deviceId) })) });
  });
  app.post('/api/classrooms', (request, response) => {
    const user = requireRole(request, 'school_admin');
    const id = randomUUID();
    const name = text(request.body.name, '班级名称', 1, 60);
    assertClassCapacity(database,user.schoolId);
    database.prepare('INSERT INTO classrooms (id, school_id, name, created_at, share_camera, share_microphone) VALUES (?, ?, ?, ?, 1, 1)').run(id, user.schoolId, name, Date.now());
    response.status(201).json({ id, name });
  });

  app.use('/api', registration.router);
  app.use('/api', accountEmailRoutes(database,mail,security,hub));
  app.use('/api', schoolAdministratorRoutes(database,security,mail,hub));
  app.use('/api', diagnosticsRoutes(database,hub));
  app.use('/api', releasesRoutes(database,options,hub));
  app.use('/api', platformRoutes(database,hub,{...options,notifyAccount:mail.notify}));
  app.use('/api', teacherRoutes(database, { ...options, registration, onAuthorizationChanged: hub.invalidateUser }));
  app.use('/api', classroomRoutes(database, hub));
  app.use('/api', deviceRoutes(database, { ...options, isDeviceOnline: hub.isOnline, onDevicesInvalidated: hub.invalidateDevices }));
  app.use('/api', messageRoutes(database, hub));
  app.use('/api', (_request, _response, next) => next(new HttpError(404, '接口不存在')));
  if (options.capacityLabEnabled) app.use('/capacity-lab/api', createCapacityLab(database, options));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url)), { index: 'index.html' }));
  app.use((error, _request, response, _next) => {
    if (error.code?.startsWith('ERR_SQLITE') && /UNIQUE constraint failed/.test(error.message)) {
      return response.status(409).json({ message: '用户名、学校或班级已存在，请核对信息' });
    }
    const status = error.status ?? 500;
    if (error.retryAfter) response.set('Retry-After', String(error.retryAfter));
    if (status >= 500) console.error(error);
    response.status(status).json({ message: status >= 500 ? '服务器处理失败，请稍后重试' : error.message,
      ...(error instanceof HttpError && status < 500 && error.code && { code: error.code }) });
  });
  let closed = false;
  return {
    server,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(cleanup);
      hub.close();
      await new Promise((resolve) => server.close(resolve));
      await schoolApplications.close();
      database.close();
    },
  };
}
