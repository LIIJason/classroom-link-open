import { Router } from 'express';
import { HttpError, requireRole, text } from './auth.js';
import { transaction } from './database.js';

const retention = 30 * 24 * 60 * 60 * 1000;
export function clearClassroomAccess(database,id) {
  const devices = database.prepare("SELECT id FROM devices WHERE classroom_id=? AND status='approved'").all(id);
  database.prepare('DELETE FROM device_admin_sessions WHERE device_id IN (SELECT id FROM devices WHERE classroom_id=?)').run(id);
  database.prepare("UPDATE devices SET status='replaced' WHERE classroom_id=? AND status='approved'").run(id);
  database.prepare('DELETE FROM device_pairings WHERE target_classroom_id=? AND classroom_id IS NULL').run(id);
  database.prepare('DELETE FROM grants WHERE classroom_id=?').run(id);
  database.prepare('DELETE FROM classroom_join_requests WHERE classroom_id=?').run(id);
  database.prepare('DELETE FROM classroom_invitations WHERE classroom_id=?').run(id);
  database.prepare('DELETE FROM classroom_transfers WHERE classroom_id=?').run(id);
  database.prepare("UPDATE messages SET status='unknown',audio=NULL WHERE classroom_id=? AND status='pending'").run(id);
  return devices.map(device=>device.id);
}

export function classroomRoutes(database, hub) {
  const router = Router();
  function owned(request) {
    const user = requireRole(request, 'teacher');
    const classroom = database.prepare(`SELECT * FROM classrooms WHERE id=? AND owner_id=?
      AND NOT EXISTS (SELECT 1 FROM classroom_takeovers p WHERE p.classroom_id=classrooms.id)`).get(request.params.id,user.id);
    if (!classroom) throw new HttpError(404, '班级不存在');
    return classroom;
  }
  function impact(id) {
    return {
      devices: database.prepare("SELECT id, name, status FROM devices WHERE classroom_id = ? AND status = 'approved'").all(id),
      teacherCount: database.prepare('SELECT COUNT(*) AS count FROM grants WHERE classroom_id = ?').get(id).count,
    };
  }
  router.get('/classrooms/deleted', (request, response) => {
    const user = requireRole(request, 'teacher');
    response.json({ classrooms: database.prepare("SELECT id, deleted_name AS name, deleted_at AS deletedAt FROM classrooms WHERE owner_id = ? AND status = 'deleted' AND deleted_at > ? ORDER BY deleted_at DESC").all(user.id, Date.now() - retention) });
  });
  router.get('/classrooms/:id/impact', (request, response) => {
    const classroom = owned(request);
    if (classroom.status === 'deleted') throw new HttpError(409, '班级已删除');
    response.json({ name: classroom.name, ...impact(classroom.id) });
  });
  router.post('/classrooms/:id/unbind-device', (request,response) => {
    const classroom=owned(request), {deviceId}=request.body;
    if (typeof deviceId!=='string') throw new HttpError(400,'请选择本班的一体机');
    transaction(database,()=>{
      if (!database.prepare("UPDATE devices SET status='replaced' WHERE id=? AND classroom_id=? AND status='approved'").run(deviceId,classroom.id).changes) {
        throw new HttpError(409,'设备绑定已变化，请刷新后重新核对');
      }
      database.prepare('DELETE FROM device_admin_sessions WHERE device_id=?').run(deviceId);
    });
    hub.invalidateDevices([deviceId]);
    response.json({ok:true});
  });
  router.post('/classrooms/:id/media-sharing', (request, response) => {
    const classroom = owned(request);
    if (classroom.status === 'deleted') throw new HttpError(409, '班级已删除，请先恢复');
    const { camera, microphone, allowCalls } = request.body;
    const changes = [camera, microphone].filter(value => value !== undefined);
    if ((!changes.length && allowCalls === undefined) || !changes.every(value => value === null || typeof value === 'boolean') ||
        (allowCalls !== undefined && typeof allowCalls !== 'boolean')) {
      throw new HttpError(400, '无效媒体共享设置');
    }
    const setting = (value, previous) => value === undefined ? previous : value === null ? null : Number(value);
    const shareCamera = setting(camera, classroom.share_camera);
    const shareMicrophone = setting(microphone, classroom.share_microphone);
    const calls = setting(allowCalls, classroom.allow_calls);
    if (shareCamera !== classroom.share_camera || shareMicrophone !== classroom.share_microphone || calls !== classroom.allow_calls) {
      database.prepare('UPDATE classrooms SET share_camera = ?, share_microphone = ?, allow_calls = ? WHERE id = ?').run(shareCamera, shareMicrophone, calls, classroom.id);
      hub.updateClassroomMedia(classroom.id, {
        camera: shareCamera !== 1 && shareCamera !== classroom.share_camera,
        microphone: shareMicrophone !== 1 && shareMicrophone !== classroom.share_microphone,
        calls: calls === 0 && calls !== classroom.allow_calls,
      });
    }
    response.json({ ok: true });
  });
  router.post('/classrooms/:id/manage', (request, response) => {
    const classroom = owned(request);
    const { action } = request.body;
    if (!['rename', 'delete', 'restore'].includes(action)) throw new HttpError(400, '无效班级操作');
    if (classroom.status === 'deleted' && action !== 'restore') throw new HttpError(409, '班级已删除，请先恢复');
    if (action === 'restore') {
      if (classroom.status !== 'deleted' || classroom.deleted_at <= Date.now() - retention) throw new HttpError(409, '班级不在30天恢复期内');
      const name = text(request.body.name ?? classroom.deleted_name, '班级名称', 1, 60);
      database.prepare("UPDATE classrooms SET name = ?, status = 'active', deleted_at = NULL, deleted_name = NULL WHERE id = ?").run(name, classroom.id);
    } else if (action === 'rename') {
      database.prepare('UPDATE classrooms SET name = ? WHERE id = ?').run(text(request.body.name, '班级名称', 1, 60), classroom.id);
    } else {
      if (request.body.confirmName !== classroom.name) throw new HttpError(409, '请输入正确的班级名称确认删除');
      const deviceIds = transaction(database, () => {
        database.prepare("UPDATE classrooms SET status = 'deleted', deleted_at = ?, deleted_name = name, name = ? WHERE id = ?").run(Date.now(), `__deleted__${classroom.id}`, classroom.id);
        return clearClassroomAccess(database,classroom.id);
      });
      hub.invalidateClassroom(classroom.id);
      hub.invalidateDevices(deviceIds);
    }
    response.json({ ok: true });
  });
  return router;
}
