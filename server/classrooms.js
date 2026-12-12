import { Router } from 'express';
import { HttpError, requireRole, text } from './auth.js';
import { transaction } from './database.js';
import { assertClassCapacity } from './platform.js';

const retention = 30 * 24 * 60 * 60 * 1000;
export function classroomRoutes(database, hub) {
  const router = Router();
  function owned(request) {
    const user = requireRole(request, 'school_admin');
    const classroom = database.prepare('SELECT * FROM classrooms WHERE id = ? AND school_id = ?').get(request.params.id, user.schoolId);
    if (!classroom) throw new HttpError(404, '班级不存在');
    return classroom;
  }
  function impact(id) {
    return {
      devices: database.prepare("SELECT id, name, status FROM devices WHERE classroom_id = ? AND status IN ('approved','pending')").all(id),
      teacherCount: database.prepare('SELECT COUNT(*) AS count FROM grants WHERE classroom_id = ?').get(id).count,
    };
  }
  router.get('/classrooms/deleted', (request, response) => {
    const user = requireRole(request, 'school_admin');
    response.json({ classrooms: database.prepare("SELECT id, deleted_name AS name, deleted_at AS deletedAt FROM classrooms WHERE school_id = ? AND status = 'deleted' AND deleted_at > ? ORDER BY deleted_at DESC").all(user.schoolId, Date.now() - retention) });
  });
  router.get('/classrooms/:id/impact', (request, response) => {
    const classroom = owned(request);
    if (classroom.status === 'deleted') throw new HttpError(409, '班级已删除');
    response.json({ name: classroom.name, ...impact(classroom.id) });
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
    if (!['rename', 'pause', 'resume', 'delete', 'restore'].includes(action)) throw new HttpError(400, '无效班级操作');
    if (classroom.status === 'deleted' && action !== 'restore') throw new HttpError(409, '班级已删除，请先恢复');
    if (action === 'restore') {
      if (classroom.status !== 'deleted' || classroom.deleted_at <= Date.now() - retention) throw new HttpError(409, '班级不在30天恢复期内');
      assertClassCapacity(database,classroom.school_id);
      const name = text(request.body.name ?? classroom.deleted_name, '班级名称', 1, 60);
      database.prepare("UPDATE classrooms SET name = ?, status = 'active', deleted_at = NULL, deleted_name = NULL WHERE id = ?").run(name, classroom.id);
    } else if (action === 'rename') {
      database.prepare('UPDATE classrooms SET name = ? WHERE id = ?').run(text(request.body.name, '班级名称', 1, 60), classroom.id);
    } else if (action === 'delete') {
      const affected = impact(classroom.id);
      if ((affected.devices.length || affected.teacherCount) && request.body.confirmName !== classroom.name) throw new HttpError(409, '该班已有设备或老师授权，请输入班级名称确认删除');
      const deviceIds = affected.devices.map((device) => device.id);
      transaction(database, () => {
        database.prepare("UPDATE classrooms SET status = 'deleted', deleted_at = ?, deleted_name = name, name = ? WHERE id = ?").run(Date.now(), `__deleted__${classroom.id}`, classroom.id);
        database.prepare('DELETE FROM grants WHERE classroom_id = ?').run(classroom.id);
        database.prepare("UPDATE devices SET status = 'replaced' WHERE classroom_id = ? AND status IN ('pending','approved')").run(classroom.id);
        database.prepare("UPDATE messages SET status = 'unknown', audio = NULL WHERE classroom_id = ? AND status = 'pending'").run(classroom.id);
      });
      hub.invalidateClassroom(classroom.id);
      hub.invalidateDevices(deviceIds);
    } else {
      const target = action === 'pause' ? 'paused' : 'active';
      database.prepare('UPDATE classrooms SET status = ? WHERE id = ?').run(target, classroom.id);
      if (target === 'paused') {
        database.prepare("UPDATE messages SET status = 'unknown', audio = NULL WHERE classroom_id = ? AND status = 'pending'").run(classroom.id);
        hub.invalidateClassroom(classroom.id);
      }
    }
    response.json({ ok: true });
  });
  return router;
}
