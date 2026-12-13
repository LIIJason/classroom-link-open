import protocol from '../student/protocol.cjs';
import { Router } from 'express';
import { transaction } from './database.js';
import { HttpError, findLoginAccount, hashToken, loginIdentifier, newToken, credentials, verifyPassword } from './auth.js';
import {failureGuard} from './security.js';

export function authenticatedDevice(database, request) {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new HttpError(401, '设备凭据无效，请重新申请接入');
  const device = database.prepare(`SELECT d.id, d.name, d.status, d.classroom_id AS classroomId,
    COALESCE(c.deleted_name, c.name) AS classroomName, c.status AS classroomStatus,
    CASE WHEN p.classroom_id IS NULL THEN c.owner_id END AS ownerId
    FROM devices d JOIN classrooms c ON c.id = d.classroom_id
    LEFT JOIN classroom_takeovers p ON p.classroom_id=c.id
    WHERE d.token_hash = ? AND d.status = 'approved' AND c.owner_id IS NOT NULL AND c.status!='deleted'
  `).get(hashToken(header.slice(7)));
  if (!device) throw new HttpError(401, '设备绑定已失效，请重新扫码绑定', 'device-binding-invalid');
  return device;
}

export function deviceRoutes(database, options) {
  const router = Router();
  const readBinding = request => authenticatedDevice(database, request);
  router.get('/devices/me', (request, response) => {
    const {ownerId,...device}=readBinding(request);
    response.json({protocol,device});
  });
  router.post('/devices/admin-authorize', async (request, response) => {
    const {action, authorization: suppliedGrant}=request.body;
    if (!['verify','exit','unbind'].includes(action)) throw new HttpError(400,'无效设备管理操作');
    const device = readBinding(request);

    function isManager(account, current) {
      return account?.active && account.role==='teacher' && account.id===current.ownerId;
    }
    function assertGrant(currentDevice) {
      if(typeof suppliedGrant!=='string'||suppliedGrant.length>100)throw new HttpError(403,'请先验证班主任身份');
      const account=database.prepare("SELECT u.* FROM device_admin_sessions a JOIN users u ON u.id=a.user_id WHERE a.token_hash=? AND a.device_id=? AND a.expires_at>? AND a.password_hash=u.password_hash").get(hashToken(suppliedGrant),currentDevice.id,Date.now());
      if(!isManager(account,currentDevice))throw new HttpError(403,'本次设备管理授权已失效，请重新验证');
    }
    if (action === 'unbind') {
      transaction(database, () => {
        const currentDevice = readBinding(request);
        assertGrant(currentDevice);
        database.prepare("UPDATE devices SET status='replaced' WHERE id=?").run(currentDevice.id);
        database.prepare('DELETE FROM device_admin_sessions WHERE device_id=?').run(currentDevice.id);
      });
      options.onDevicesInvalidated?.([device.id]);
      return response.json({ok:true});
    }
    if(typeof suppliedGrant==='string'&&suppliedGrant.length<=100){
      assertGrant(device);
      return response.json({ok:true});
    }
    const identifier=loginIdentifier(request.body.username);
    const {password}=credentials({username:'device',password:request.body.password});
    const candidate = findLoginAccount(database, identifier);
    const account = isManager(candidate,device) ? candidate : null;
    const guardKey = account ? `device-admin:account:${account.id}` : `device-admin:device:${device.id}`;
    const guard = failureGuard(database, [guardKey]);
    const fallback = '00000000000000000000000000000000:' + '00'.repeat(64);
    const valid = await verifyPassword(password, account?.password_hash ?? fallback);
    if (!valid || !account) throw new HttpError(403, '请使用班主任账号授权');
    // 密码校验期间绑定可能被替换，必须再次验证。
    const currentDevice = readBinding(request);

    const current=findLoginAccount(database,identifier);
    if(current?.id!==account.id || !isManager(current,currentDevice) || current.password_hash!==account.password_hash) {
      throw new HttpError(403,'管理员身份已变更，请重新授权');
    }
    const authorization=newToken();
    database.prepare('INSERT INTO device_admin_sessions VALUES (?,?,?,?,?)').run(hashToken(authorization),account.id,device.id,account.password_hash,Date.now()+60000);
    guard.success();response.json({ ok: true,authorization });
  });
  return router;
}
