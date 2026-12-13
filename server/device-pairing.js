import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { hashToken, HttpError, redactAccountEmails, requireRole, text } from './auth.js';
import { transaction } from './database.js';
import { failureGuard } from './security.js';
import protocol from '../student/protocol.cjs';

const lifetime = 5 * 60_000;
function key(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new HttpError(400,'接入凭据无效');
  return hashToken(value);
}

export function devicePairingRoutes(db, hub) {
  const router = Router();
  const find = db.prepare('SELECT * FROM device_pairings WHERE proof_hash=?');
  const scan = db.prepare('SELECT * FROM device_pairings WHERE code_hash=?');
  const binding = db.prepare('SELECT classroom_id AS id,status FROM devices WHERE token_hash=?');
  const currentTeacher = db.prepare(`SELECT u.id,u.name,
    COALESCE(CASE WHEN r.user_id IS NOT NULL THEN e.email END,u.username) AS account FROM users u
    LEFT JOIN administrator_emails e ON e.user_id=u.id LEFT JOIN email_registered_users r ON r.user_id=u.id
    WHERE u.id=? AND u.role='teacher' AND u.active=1`);
  const target = db.prepare(`SELECT c.name,d.id AS deviceId,d.name AS deviceName FROM classrooms c
    LEFT JOIN devices d ON d.classroom_id=c.id AND d.status='approved'
    WHERE c.id=? AND c.owner_id=? AND c.status='active'
    AND NOT EXISTS (SELECT 1 FROM classroom_takeovers p WHERE p.classroom_id=c.id)`);

  function deviceStatus(proof) {
    const bound = binding.get(proof);
    if (bound) return bound.status === 'approved' ? {status:'bound',classroomId:bound.id} : {status:'expired'};
    const pair = find.get(proof);
    if (!pair || pair.expires_at<=Date.now()) return {status:'expired'};
    const teacher = currentTeacher.get(pair.teacher_id);
    return {
      status:teacher ? 'review' : 'waiting', expiresAt:pair.expires_at,
      ...(teacher && {teacher:{id:teacher.id,name:redactAccountEmails(teacher.name),account:redactAccountEmails(teacher.account)},
        classroomName:pair.classroom_name,
        replacing:!!pair.replaces_device_id,existing:!!pair.target_classroom_id}),
    };
  }

  router.post('/device-pairings/start',(request,response)=>{
    if(request.body.protocol!==protocol) throw new HttpError(409,'请安装教室连接首版学生端后扫码绑定');
    const proof=key(request.body.proof), code=key(request.body.code);
    const name=text(request.body.name,'设备名称',1,80);
    const result=transaction(db,()=>{
      if (binding.get(proof) || find.get(proof)) return deviceStatus(proof);
      failureGuard(db,['ip:device-pairing:'+hashToken(request.ip)]);
      db.prepare('INSERT INTO device_pairings (proof_hash,code_hash,device_name,expires_at) VALUES (?,?,?,?)')
        .run(proof,code,name,Date.now()+lifetime);
      return deviceStatus(proof);
    });
    response.json({...result,protocol});
  });
  router.post('/device-pairings/status',(request,response)=>response.json({...deviceStatus(key(request.body.proof)),protocol}));
  router.post('/device-pairings/cancel',(request,response)=>{
    const proof=key(request.body.proof);
    const result=transaction(db,()=>{
      if (!binding.get(proof)) db.prepare('DELETE FROM device_pairings WHERE proof_hash=?').run(proof);
      return deviceStatus(proof);
    });
    response.json({...result,protocol});
  });

  router.post('/device-pairings/scan',(request,response)=>{
    const teacher=requireRole(request,'teacher'), code=key(request.body.code);
    const {classroomId,replace}=request.body;
    const result=transaction(db,()=>{
      const pair=scan.get(code);
      if (!pair || pair.expires_at<=Date.now() || pair.classroom_id) throw new HttpError(410,'二维码已失效，请在一体机重新生成');
      if (pair.teacher_id && pair.teacher_id!==teacher.id) throw new HttpError(409,'二维码已由老师使用，请在一体机重新生成');
      if (pair.teacher_id) return {status:'review',name:pair.classroom_name};
      let room;
      if (classroomId) {
        if (typeof classroomId!=='string') throw new HttpError(400,'请选择班级');
        room=target.get(classroomId,teacher.id);
        if (!room) throw new HttpError(404,'只能绑定自己负责的正常班级');
        if (room.deviceId && replace!==true) throw new HttpError(409,'该班级已有一体机，请确认替换后重新提交');
      }
      const name=room?.name ?? text(request.body.name,'班级名称',1,60);
      db.prepare('UPDATE device_pairings SET teacher_id=?,classroom_name=?,target_classroom_id=?,replaces_device_id=? WHERE proof_hash=?')
        .run(teacher.id,name,room?classroomId:null,room?.deviceId??null,pair.proof_hash);
      return {status:'review',name};
    });
    response.json(result);
  });
  router.post('/device-pairings/progress',(request,response)=>{
    const teacher=requireRole(request,'teacher'), pair=scan.get(key(request.body.code));
    if (!pair || pair.expires_at<=Date.now()) return response.json({status:'expired'});
    if (!pair.teacher_id) return response.json({status:'waiting'});
    if (pair.teacher_id!==teacher.id) return response.json({status:'expired'});
    response.json(pair.classroom_id ? {status:'bound',classroomId:pair.classroom_id} : {status:'review',name:pair.classroom_name});
  });

  router.post('/device-pairings/confirm',(request,response)=>{
    const proof=key(request.body.proof);
    let replacedId;
    const result=transaction(db,()=>{
      const status=deviceStatus(proof), pair=find.get(proof);
      if (status.status==='bound') return status;
      if (status.status!=='review' || !pair || status.teacher.id!==request.body.teacherId) {
        throw new HttpError(409,'申请人已变化或二维码已失效，请在一体机重新核对');
      }
      const id=pair.target_classroom_id ?? randomUUID(), time=Date.now();
      if (pair.target_classroom_id) {
        const room=target.get(id,pair.teacher_id);
        if (!room || room.name!==pair.classroom_name || room.deviceId!==pair.replaces_device_id) {
          throw new HttpError(409,'该班级或设备绑定已变化，请取消二维码后重新核对');
        }
        if (room.deviceId) {
          db.prepare("UPDATE devices SET status='replaced' WHERE id=?").run(room.deviceId);
          replacedId=room.deviceId;
        }
      } else {
        db.prepare('INSERT INTO classrooms (id,name,created_at,share_camera,share_microphone,allow_calls,owner_id) VALUES (?,?,?,1,1,1,?)')
          .run(id,pair.classroom_name,time,pair.teacher_id);
      }
      db.prepare("INSERT INTO devices (id,classroom_id,name,token_hash,status,created_at) VALUES (?,?,?,?,'approved',?)")
        .run(randomUUID(),id,pair.device_name,proof,time);
      db.prepare('UPDATE device_pairings SET classroom_id=?,expires_at=? WHERE proof_hash=?').run(id,time+lifetime,proof);
      return {status:'bound',classroomId:id};
    });
    if (replacedId) hub.invalidateDevices([replacedId]);
    response.json({...result,protocol});
  });
  return router;
}
