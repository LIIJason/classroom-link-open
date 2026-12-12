import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { transaction } from './database.js';
import { HttpError, findLoginAccount, hashToken, loginIdentifier, newToken, requireRole, text, credentials, verifyPassword } from './auth.js';
import {failureGuard} from './security.js';

export function authenticatedDevice(database, request, { allowClosed = false } = {}) {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new HttpError(401, '设备凭据无效，请重新申请接入');
  const device = database.prepare(`SELECT d.id, d.name, d.status, d.classroom_id AS classroomId,
    COALESCE(c.deleted_name, c.name) AS classroomName, c.school_id AS schoolId, s.name AS schoolName, s.lifecycle AS schoolState
    FROM devices d JOIN classrooms c ON c.id = d.classroom_id JOIN schools s ON s.id = c.school_id
    WHERE d.token_hash = ? AND d.status IN ('pending','approved') AND s.status = 'approved'
  `).get(hashToken(header.slice(7)));
  if (!device) throw new HttpError(401, '设备绑定已失效，请联系学校管理员', 'device-binding-invalid');
  if (device.schoolState === 'closed' && !allowClosed) throw new HttpError(403, '学校已注销');
  return device;
}

export function deviceRoutes(database, options) {
  const router = Router();
  function assertDeviceAdminAction(device, action) {
    if (device.status !== 'approved') throw new HttpError(403, '设备尚未批准');
    if (device.schoolState === 'closed' && ['verify','unbind'].includes(action)) return;
    if (action === 'unbind') throw new HttpError(403, '仅在学校已注销时可解除本机绑定');
    if (device.schoolState === 'active') return;
    if (device.schoolState === 'paused' && ['verify','exit'].includes(action)) return;
    throw new HttpError(403, device.schoolState === 'paused' ? '学校已停用，仅支持验证本校管理员后退出学生端' : '学校已注销');
  }
  router.get('/schools/search', (request, response) => {
    const query = text(request.query.q, '学校名称', 2, 100);
    const schools = database.prepare("SELECT id, name, region FROM schools WHERE status = 'approved' AND lifecycle='active' AND instr(name, ?) > 0 ORDER BY name LIMIT 30").all(query);
    response.json({ schools });
  });
  router.get('/schools/:id/classrooms', (request, response) => {
    const school = database.prepare("SELECT id FROM schools WHERE id = ? AND status = 'approved' AND lifecycle='active'").get(request.params.id);
    if (!school) throw new HttpError(404, '学校不存在或尚未开通');
    response.json({ classrooms: database.prepare("SELECT id, name FROM classrooms WHERE school_id = ? AND status = 'active' ORDER BY name").all(school.id) });
  });
  router.post('/devices/apply', (request, response) => {
    const { schoolId, classroomId } = request.body;
    const name = text(request.body.name, '设备名称', 1, 80);
    if (typeof schoolId !== 'string' || typeof classroomId !== 'string') throw new HttpError(400, '请选择学校和班级');
    const classroom = database.prepare("SELECT c.id FROM classrooms c JOIN schools s ON s.id = c.school_id WHERE c.id = ? AND c.school_id = ? AND s.status = 'approved' AND s.lifecycle='active' AND c.status = 'active'").get(classroomId, schoolId);
    if (!classroom) throw new HttpError(404, '学校或班级不存在');
    const id = randomUUID();
    const token = newToken();
    database.prepare("INSERT INTO devices VALUES (?, ?, ?, ?, 'pending', ?)").run(id, classroomId, name, hashToken(token), Date.now());
    response.status(201).json({ id, token });
  });
  const readBinding = request => authenticatedDevice(database, request, { allowClosed: true });
  const adminMode = device => device.schoolState === 'closed' ? { unbindOnly: true } :
    device.schoolState === 'paused' ? { exitOnly: true } : {};
  router.get('/devices/me', (request, response) => response.json({ device: readBinding(request) }));
  router.post('/devices/admin-authorize', async (request, response) => {
    const {action, authorization: suppliedGrant}=request.body;
    if (action !== undefined && !['verify','exit','permissions','unbind'].includes(action)) throw new HttpError(400,'无效设备管理操作');
    const device = readBinding(request);
    assertDeviceAdminAction(device, action);
    function assertGrant(currentDevice) {
      if(typeof suppliedGrant!=='string'||suppliedGrant.length>100)throw new HttpError(403,'请先验证本校学校管理员');
      const grant=database.prepare("SELECT 1 FROM device_admin_sessions a JOIN users u ON u.id=a.user_id WHERE a.token_hash=? AND a.device_id=? AND a.expires_at>? AND a.password_hash=u.password_hash AND u.role='school_admin' AND u.active=1 AND u.school_id=?").get(hashToken(suppliedGrant),currentDevice.id,Date.now(),currentDevice.schoolId);
      if(!grant)throw new HttpError(403,'本次设备管理授权已失效，请重新验证');
    }
    if (action === 'unbind') {
      transaction(database, () => {
        const currentDevice = readBinding(request);
        assertDeviceAdminAction(currentDevice, action);
        assertGrant(currentDevice);
        database.prepare("UPDATE devices SET status='replaced' WHERE id=?").run(currentDevice.id);
        database.prepare('DELETE FROM device_admin_sessions WHERE device_id=?').run(currentDevice.id);
      });
      options.onDevicesInvalidated?.([device.id]);
      return response.json({ok:true});
    }
    if(typeof suppliedGrant==='string'&&suppliedGrant.length<=100){
      assertGrant(device);
      if (action === 'permissions') throw new HttpError(409, '请在学校网页后台的班级管理中设置媒体共享');
      return response.json({ok:true, ...adminMode(device)});
    }
    const identifier=loginIdentifier(request.body.username);
    const {password}=credentials({username:'device',password:request.body.password});
    const candidate = findLoginAccount(database, identifier);
    const account = candidate?.active && candidate.role === 'school_admin' && candidate.school_id === device.schoolId ? candidate : null;
    const guardKey = account ? `device-admin:${device.schoolId}:account:${account.id}` : `device-admin:${device.schoolId}:device:${device.id}`;
    const guard = failureGuard(database, [guardKey]);
    const fallback = '00000000000000000000000000000000:' + '00'.repeat(64);
    const valid = await verifyPassword(password, account?.password_hash ?? fallback);
    if (!valid || !account) throw new HttpError(403, '请使用本校学校管理员账号授权');
    // 密码校验期间绑定可能被替换，必须再次验证。
    const currentDevice = readBinding(request);
    assertDeviceAdminAction(currentDevice, action);
    const current=findLoginAccount(database,identifier);
    if(current?.id!==account.id || current.role!=='school_admin' || current.school_id!==device.schoolId || !current.active || current.password_hash!==account.password_hash) {
      throw new HttpError(403,'管理员身份已变更，请重新授权');
    }
    if (action === 'permissions') throw new HttpError(409, '请在学校网页后台的班级管理中设置媒体共享');
    const authorization=newToken();
    database.prepare('INSERT INTO device_admin_sessions VALUES (?,?,?,?,?)').run(hashToken(authorization),account.id,device.id,account.password_hash,Date.now()+60000);
    guard.success();response.json({ ok: true,authorization, ...adminMode(currentDevice) });
  });
  router.post('/devices/cancel', (request, response) => {
    const device = authenticatedDevice(database, request);
    const result = database.prepare("UPDATE devices SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(device.id);
    if (!result.changes) throw new HttpError(409, '设备已批准，请联系学校管理员处理替换');
    response.json({ ok: true });
  });
  router.get('/devices', (request, response) => {
    const user = requireRole(request, 'school_admin');
    const devices = database.prepare(`SELECT d.id, d.name, d.status, COALESCE(c.deleted_name, c.name) AS classroomName, d.classroom_id AS classroomId,
      d.created_at AS createdAt FROM devices d JOIN classrooms c ON c.id = d.classroom_id
      WHERE c.school_id = ? ORDER BY d.created_at DESC`).all(user.schoolId);
    response.json({ devices: devices.map((device) => ({ ...device, online: options.isDeviceOnline?.(device.id) ?? false })) });
  });
  router.post('/devices/approval', (request, response) => {
    const user = requireRole(request, 'school_admin');
    const { deviceIds, replace } = request.body;
    if (!Array.isArray(deviceIds) || deviceIds.length < 1 || deviceIds.length > 100 || deviceIds.some((id) => typeof id !== 'string') || typeof replace !== 'boolean') {
      throw new HttpError(400, '请选择待批准设备和替换方式');
    }
    const invalidated = [];
    transaction(database, () => {
      const classroomIds = new Set();
      for (const id of new Set(deviceIds)) {
        const device = database.prepare('SELECT d.* FROM devices d JOIN classrooms c ON c.id = d.classroom_id WHERE d.id = ? AND c.school_id = ? AND c.status = \'active\'').get(id, user.schoolId);
        if (!device) throw new HttpError(404, '设备申请不存在');
        if (device.status !== 'pending') throw new HttpError(409, '设备申请已处理，请刷新');
        if (classroomIds.has(device.classroom_id)) throw new HttpError(409, '同一批次每班只能批准一台设备');
        classroomIds.add(device.classroom_id);
        const previous = database.prepare("SELECT id FROM devices WHERE classroom_id = ? AND status = 'approved'").get(device.classroom_id);
        if (previous && !replace) throw new HttpError(409, '该班级已绑定设备，请确认替换');
        if (previous) {
          database.prepare("UPDATE devices SET status = 'replaced' WHERE id = ?").run(previous.id);
          invalidated.push(previous.id);
        }
        database.prepare("UPDATE devices SET status = 'approved' WHERE id = ?").run(id);
      }
    });
    options.onDevicesInvalidated?.(invalidated);
    response.json({ ok: true });
  });
  return router;
}
