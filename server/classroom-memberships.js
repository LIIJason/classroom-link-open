import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { findLoginAccount, hashToken, HttpError, loginIdentifier, newToken, redactAccountEmails, requireRole, sessionUser } from './auth.js';
import { transaction } from './database.js';
import { recordAudit } from './platform.js';

function displayTeacher(teacher) {
  return { ...teacher, name: redactAccountEmails(teacher.name) };
}

const invitationLifetime = 10 * 60_000;
function invitationHash(code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new HttpError(400,'班级邀请二维码无效，请重新扫码');
  return hashToken(code);
}

export function classroomMembershipRoutes(db, hub, publicOrigin, secureCookies) {
  const router = Router();
  const getRoom = db.prepare(`SELECT c.id,c.name,c.owner_id AS ownerId,c.status,
      c.share_camera AS shareCamera,c.share_microphone AS shareMicrophone,c.allow_calls AS allowCalls,
      (p.classroom_id IS NOT NULL) AS pendingTakeover,p.transfer_id AS takeoverTransferId
    FROM classrooms c LEFT JOIN classroom_takeovers p ON p.classroom_id=c.id WHERE c.id=?`);
  const getTeacher = db.prepare(`SELECT u.id,u.name FROM users u
    WHERE u.id=? AND u.role='teacher' AND u.active=1`);
  const member = db.prepare('SELECT 1 FROM grants WHERE classroom_id=? AND user_id=?');
  const grant = db.prepare('INSERT OR IGNORE INTO grants (user_id,classroom_id) VALUES (?,?)');
  const addAudit = (actor, room, action, detail) => recordAudit(db, actor,action, {classroomId:room.id,classroom:room.name,...detail});

  function owner(user, id) {
    const room = getRoom.get(id);
    if (!room || room.ownerId !== user.id) throw new HttpError(404, '班级不存在或你已不是负责人');
    if (room.status === 'deleted' || room.pendingTakeover) throw new HttpError(409, '班级当前不可办理此操作');
    return room;
  }

  const findInvitation = db.prepare(`SELECT c.id,c.name,c.owner_id AS ownerId,i.expires_at AS expiresAt
    FROM classroom_invitations i JOIN classrooms c ON c.id=i.classroom_id
    WHERE i.code_hash=? AND i.expires_at>? AND c.status='active' AND c.owner_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM classroom_takeovers p WHERE p.classroom_id=c.id)`);
  const clearInvitation = db.prepare('DELETE FROM classroom_invitations WHERE classroom_id=?');
  function validInvitation(code) {
    const room = findInvitation.get(invitationHash(code),Date.now());
    if (!room) throw new HttpError(410,'班级邀请二维码已过期或作废，请联系班主任重新生成');
    return room;
  }

  router.post('/classroom-memberships/:id/invitation', async (request, response) => {
    const user = requireRole(request,'teacher');
    owner(user,request.params.id);
    const code = newToken();
    const origin = publicOrigin ?? `${secureCookies ? 'https' : request.protocol}://${request.get('host')}`;
    const qr = await QRCode.toDataURL(new URL('/#join-class/'+code,origin).href,{width:250,margin:3});
    const room = owner(requireRole({user:sessionUser(db,request)},'teacher'),request.params.id);
    if (room.status !== 'active') throw new HttpError(409,'班级当前不可用');
    const expiresAt = Date.now()+invitationLifetime;
    db.prepare(`INSERT INTO classroom_invitations (classroom_id,code_hash,expires_at) VALUES (?,?,?)
      ON CONFLICT(classroom_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at`)
      .run(room.id,hashToken(code),expiresAt);
    response.json({code,qr,expiresAt});
  });

  router.post('/classroom-memberships/:id/invitation/revoke', (request, response) => {
    const user = requireRole(request,'teacher');
    const room = owner(user,request.params.id);
    clearInvitation.run(room.id);
    response.json({ok:true});
  });

  router.post('/classroom-invitations/preview', (request, response) => {
    requireRole(request,'teacher');
    const {name,expiresAt} = validInvitation(request.body.code);
    response.json({name,expiresAt});
  });

  router.post('/classroom-invitations/join', (request, response) => {
    const user = requireRole(request,'teacher');
    transaction(db, () => {
      const room = validInvitation(request.body.code);
      if (room.ownerId === user.id || member.get(room.id,user.id)) throw new HttpError(409,'你已加入这个班级');
      db.prepare(`INSERT INTO classroom_join_requests VALUES (?,?,'pending',?)
        ON CONFLICT(classroom_id,user_id) DO UPDATE SET status='pending',requested_at=excluded.requested_at
        WHERE classroom_join_requests.status!='pending'`).run(room.id,user.id,Date.now());
    });
    response.json({ok:true});
  });

  router.get('/classroom-memberships', (request, response) => {
    const user = requireRole(request,'teacher');
    const applications = db.prepare(`SELECT c.name,r.status,r.requested_at AS requestedAt
      FROM classroom_join_requests r JOIN classrooms c ON c.id=r.classroom_id
      WHERE r.user_id=? AND c.status='active' AND r.status!='approved' ORDER BY r.requested_at DESC`).all(user.id);
    const transfers = db.prepare(`SELECT t.id,c.name,previous.name AS formerName,
        t.keep_members AS keepMembers,t.keep_former AS keepFormer,d.name AS deviceName,
        COALESCE(p.transfer_id=t.id,0) AS platformTakeover,
        (SELECT COUNT(*) FROM grants WHERE classroom_id=c.id AND user_id NOT IN(t.from_user,t.to_user)) AS memberCount
      FROM classroom_transfers t JOIN classrooms c ON c.id=t.classroom_id
      JOIN users previous ON previous.id=t.from_user LEFT JOIN devices d ON d.classroom_id=c.id AND d.status='approved'
      LEFT JOIN classroom_takeovers p ON p.classroom_id=c.id
      WHERE t.to_user=? AND c.owner_id=t.from_user AND c.status='active'
        AND (p.classroom_id IS NULL OR p.transfer_id=t.id) ORDER BY t.requested_at DESC`).all(user.id);
    response.json({applications,transfers:transfers.map(transfer => ({...transfer,formerName:redactAccountEmails(transfer.formerName)}))});
  });

  router.get('/classroom-memberships/:id', (request, response) => {
    const user = requireRole(request,'teacher');
    const room = owner(user,request.params.id);
    const device = db.prepare("SELECT id,name FROM devices WHERE classroom_id=? AND status='approved'").get(room.id);
    const requests = db.prepare(`SELECT u.id,u.name,r.requested_at AS requestedAt FROM classroom_join_requests r
      JOIN users u ON u.id=r.user_id WHERE r.classroom_id=? AND r.status='pending' ORDER BY r.requested_at`).all(room.id);
    const members = db.prepare(`SELECT u.id,u.name FROM grants g JOIN users u ON u.id=g.user_id
      WHERE g.classroom_id=? AND u.id<>? ORDER BY u.name`).all(room.id,user.id);
    const transfer = db.prepare(`SELECT t.id,u.name,u.id AS targetId FROM classroom_transfers t
      JOIN users u ON u.id=t.to_user WHERE t.classroom_id=? AND t.from_user=?`).get(room.id,user.id);
    const invitation = db.prepare('SELECT expires_at AS expiresAt FROM classroom_invitations WHERE classroom_id=? AND expires_at>?').get(room.id,Date.now());
    response.json({room,device,invitation,requests:requests.map(displayTeacher),
      members:members.map(displayTeacher),transfer:transfer && displayTeacher(transfer)});
  });

  router.post('/classroom-memberships/:id/join-decision', (request, response) => {
    const user = requireRole(request,'teacher');
    const {userId,decision} = request.body;
    if (typeof userId !== 'string' || !['approved','rejected'].includes(decision)) throw new HttpError(400,'申请处理结果无效');
    transaction(db, () => {
      const room = owner(user,request.params.id);
      if (room.status!=='active') throw new HttpError(409,'班级当前不可用');
      if (decision === 'approved' && !getTeacher.get(userId)) throw new HttpError(409,'老师账号当前不可用');
      const updated = db.prepare("UPDATE classroom_join_requests SET status=? WHERE classroom_id=? AND user_id=? AND status='pending'")
        .run(decision,room.id,userId);
      if (!updated.changes) throw new HttpError(409,'申请已处理，请刷新');
      if (decision === 'approved') grant.run(userId,room.id);
      addAudit(user,room,'classroom-join-decided',{userId,decision});
    });
    response.json({ok:true});
  });

  router.post('/classroom-memberships/:id/recipient', (request, response) => {
    const user = requireRole(request,'teacher');
    owner(user,request.params.id);
    const identifier = loginIdentifier(request.body.account);
    const account = findLoginAccount(db,identifier);
    const target = account && account.id !== user.id && getTeacher.get(account.id);
    if (!target) throw new HttpError(404,'找不到可接任的老师账号');
    response.json({target:displayTeacher(target)});
  });

  router.post('/classroom-memberships/:id/revoke-member', (request, response) => {
    const teacher=requireRole(request,'teacher'), {userId}=request.body;
    if (typeof userId!=='string' || userId===teacher.id) throw new HttpError(400,'请选择科任老师');
    const room=owner(teacher,request.params.id);
    transaction(db,()=>{
      if (!db.prepare('DELETE FROM grants WHERE user_id=? AND classroom_id=?').run(userId,room.id).changes) {
        throw new HttpError(404,'该老师没有本班授权');
      }
      db.prepare('DELETE FROM classroom_join_requests WHERE user_id=? AND classroom_id=?').run(userId,room.id);
      addAudit(teacher,room,'classroom-member-revoked',{userId});
    });
    hub.invalidateClassroomMembers(room.id,[userId]);
    response.json({ok:true});
  });

  router.post('/classroom-memberships/:id/transfer', (request, response) => {
    const user = requireRole(request,'teacher');
    const {targetId,keepMembers,keepFormer} = request.body;
    if (typeof targetId !== 'string' || targetId === user.id || typeof keepMembers !== 'boolean' || typeof keepFormer !== 'boolean') {
      throw new HttpError(400,'请选择接任人和授权处理方式');
    }
    transaction(db, () => {
      const room = owner(user,request.params.id);
      if (room.status!=='active') throw new HttpError(409,'班级当前不可用');
      if (!getTeacher.get(targetId)) throw new HttpError(409,'接任人账号当前不可用');
      if (db.prepare('SELECT 1 FROM classroom_transfers WHERE classroom_id=?').get(room.id)) throw new HttpError(409,'已有待接受的移交，请先撤回');
      db.prepare(`INSERT INTO classroom_transfers (id,classroom_id,from_user,to_user,keep_members,keep_former,requested_at)
        VALUES (?,?,?,?,?,?,?)`).run(randomUUID(),room.id,user.id,targetId,Number(keepMembers),Number(keepFormer),Date.now());
      addAudit(user,room,'classroom-transfer-requested',{targetId,keepMembers,keepFormer});
    });
    response.status(201).json({ok:true});
  });

  router.post('/classroom-transfers/:id/decision', (request, response) => {
    const user = requireRole(request,'teacher');
    const {action} = request.body;
    if (!['accept','decline','cancel'].includes(action)) throw new HttpError(400,'无效的移交操作');
    const result = transaction(db, () => {
      const transfer = db.prepare('SELECT * FROM classroom_transfers WHERE id=?').get(request.params.id);
      if (!transfer || (action === 'cancel' ? transfer.from_user : transfer.to_user) !== user.id) throw new HttpError(404,'移交邀请不存在');
      const room = getRoom.get(transfer.classroom_id);
      const takeover = room?.takeoverTransferId === transfer.id;
      if (room?.pendingTakeover && (!takeover || action==='cancel')) throw new HttpError(404,'移交邀请不存在');
      if (action === 'accept' && (!room || room.status !== 'active' || room.ownerId !== transfer.from_user ||
          (!takeover && !getTeacher.get(transfer.from_user)))) {
        throw new HttpError(409,'班级状态已变化，无法接受移交');
      }
      const removed = [];
      if (action === 'accept') {
        if (!transfer.keep_members) {
          const others = db.prepare('SELECT user_id FROM grants WHERE classroom_id=? AND user_id NOT IN (?,?)')
            .all(room.id,transfer.from_user,user.id);
          db.prepare('DELETE FROM grants WHERE classroom_id=? AND user_id NOT IN (?,?)').run(room.id,transfer.from_user,user.id);
          removed.push(...others.map(row => row.user_id));
        }
        // Ownership itself is an access grant. Leave only a deliberate teaching grant for the former owner.
        db.prepare('DELETE FROM grants WHERE classroom_id=? AND user_id IN (?,?)').run(room.id,transfer.from_user,user.id);
        if (transfer.keep_former) grant.run(transfer.from_user,room.id);
        else removed.push(transfer.from_user);
        db.prepare('UPDATE classrooms SET owner_id=? WHERE id=?').run(user.id,room.id);
        if (takeover) db.prepare('DELETE FROM classroom_takeovers WHERE classroom_id=?').run(room.id);
        clearInvitation.run(room.id);
        db.prepare("UPDATE classroom_join_requests SET status='approved' WHERE classroom_id=? AND user_id=?").run(room.id,user.id);
      }
      db.prepare('DELETE FROM classroom_transfers WHERE id=?').run(transfer.id);
      if (room) addAudit(user,room,takeover?'classroom-takeover-decided':'classroom-transfer-decided',{action,previousId:transfer.from_user,targetId:transfer.to_user,revokedCount:removed.length});
      return {classroomId:transfer.classroom_id,removed};
    });
    if (result.removed.length) hub.invalidateClassroomMembers(result.classroomId,result.removed);
    response.json({ok:true,classroomId:result.classroomId});
  });

  return router;
}
