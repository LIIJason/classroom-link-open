import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLoginAccount, hashToken, HttpError, loginIdentifier, redactAccountEmails, requireRole, revokeAccountSessions, text } from './auth.js';
import { transaction } from './database.js';
import { clearClassroomAccess } from './classrooms.js';

const bundledGuideDirectory = fileURLToPath(new URL('./platform-guide/', import.meta.url));
const platformGuideImages = new Set(['guide-teacher-accounts.png', 'guide-platform-rollout.png']);

export function recordAudit(db, actor, action, detail) {
  db.prepare('INSERT INTO audit_log VALUES (?, ?, ?, ?, ?, ?)').run(randomUUID(), actor.id, redactAccountEmails(actor.username), action, JSON.stringify(detail), Date.now());
}
export function validateWatchLimit(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 1)) {
    throw new HttpError(400, '观看上限须为正整数，或选择不限');
  }
  return value;
}

export function platformRoutes(db, hub, guideDirectory = process.env.CLASSROOM_PLATFORM_GUIDE_DIR || bundledGuideDirectory) {
  const router = Router();
  const guideRoot = resolve(guideDirectory);
  function sendGuideFile(response, next, filename) {
    response.sendFile(filename, { root: guideRoot }, error => {
      if (error) next(error.status === 404 ? new HttpError(404, '尚未部署平台管理指南或配图') : error);
    });
  }
  router.get('/platform/guide', (request,response,next) => {
    requireRole(request,'platform_admin');
    sendGuideFile(response, next, 'index.html');
  });
  router.get('/platform/guide/assets/:filename', (request,response,next) => {
    requireRole(request,'platform_admin');
    const { filename } = request.params;
    if (!platformGuideImages.has(filename)) throw new HttpError(404,'指南配图不存在');
    sendGuideFile(response, next, filename);
  });
  const ownedClasses = db.prepare(`SELECT c.id,c.name,p.reclaimed FROM classrooms c
    LEFT JOIN classroom_takeovers p ON p.classroom_id=c.id
    WHERE c.owner_id=? AND c.status='active' ORDER BY c.name,c.id`);
  const devicesForBan = db.prepare("SELECT id,name FROM devices WHERE classroom_id=? AND status='approved' ORDER BY id");
  const grantsForBan = db.prepare('SELECT user_id FROM grants WHERE classroom_id=? AND user_id<>? ORDER BY user_id');
  const requestsForBan = db.prepare("SELECT user_id FROM classroom_join_requests WHERE classroom_id=? AND status='pending' ORDER BY user_id");
  function banClassImpact(room,userId) {
    const devices=devicesForBan.all(room.id);
    const members=grantsForBan.all(room.id,userId);
    const requests=requestsForBan.all(room.id);
    return {...room,devices,teacherCount:members.length,pendingCount:requests.length,
      revision:hashToken(JSON.stringify([room.id,room.name,devices,members,requests]))};
  }
  router.post('/platform/teachers/search', (request,response)=>{
    requireRole(request,'platform_admin');
    const query = typeof request.body.query === 'string' ? request.body.query.trim().slice(0,254).toLowerCase() : '';
    const status = request.body.status ?? 'all';
    const page = request.body.page ?? 1;
    if (!['all','active','banned'].includes(status) || !Number.isSafeInteger(page) || page<1 || page>100000) {
      throw new HttpError(400,'账号筛选条件无效');
    }
    const rows = db.prepare(`SELECT u.id, CASE WHEN er.user_id IS NULL THEN u.username END AS username,
      e.email,u.active
      FROM users u LEFT JOIN administrator_emails e ON e.user_id=u.id
      LEFT JOIN email_registered_users er ON er.user_id=u.id
      WHERE u.role='teacher' AND (?='all' OR u.active=(?='active'))
      AND (?='' OR (er.user_id IS NULL AND instr(lower(u.username),?)>0) OR instr(lower(e.email),?)>0)
      ORDER BY u.created_at DESC,u.id LIMIT 31 OFFSET ?`).all(status,status,query,query,query,(page-1)*30);
    response.json({teachers:rows.slice(0,30),hasNext:rows.length>30});
  });

  router.get('/platform/teachers/:id/ban-impact', (request,response)=>{
    requireRole(request,'platform_admin');
    const userId=request.params.id;
    if (!db.prepare("SELECT 1 FROM users WHERE id=? AND role='teacher' AND active=1").get(userId)) throw new HttpError(404,'该老师账号当前不可封禁');
    const personalGrantCount=db.prepare(`SELECT COUNT(*) AS count FROM grants g JOIN classrooms c ON c.id=g.classroom_id
      WHERE g.user_id=? AND c.owner_id<>? AND c.status='active'`).get(userId,userId).count;
    response.json({personalGrantCount,classrooms:ownedClasses.all(userId).map(room=>banClassImpact(room,userId))});
  });

  router.post('/platform/teachers/:id/status', (request,response)=>{
    const actor = requireRole(request,'platform_admin');
    const {active,revokePersonalGrants=false,reclaim=[]} = request.body;
    if (typeof active !== 'boolean' || typeof revokePersonalGrants !== 'boolean' || !Array.isArray(reclaim) ||
        reclaim.some(room=>!room || ['id','confirmName','revision'].some(key=>typeof room[key]!=='string')) ||
        (active && (reclaim.length || revokePersonalGrants))) throw new HttpError(400,'请选择有效的账号状态和班级处理方式');
    const userId = request.params.id;
    const reclaimed = new Map();
    const changed = transaction(db,()=>{
      const teacher = db.prepare("SELECT active FROM users WHERE id=? AND role='teacher'").get(userId);
      if (!teacher) throw new HttpError(404,'老师账号不存在');
      if (Boolean(teacher.active)===active) {
        if (reclaim.length) throw new HttpError(409,'账号状态已变化，请刷新后重新核对');
        return false;
      }
      const rooms = active ? [] : ownedClasses.all(userId);
      for (const item of reclaim) {
        const room = rooms.find(entry=>entry.id===item.id);
        if (!room || room.reclaimed || reclaimed.has(item.id) || item.confirmName!==room.name ||
            item.revision!==banClassImpact(room,userId).revision) {
          throw new HttpError(409,'班级或影响范围已变化，请重新打开封禁确认');
        }
        reclaimed.set(item.id,[]);
      }
      db.prepare("UPDATE users SET active=? WHERE id=? AND role='teacher'").run(Number(active),userId);
      if (!active) {
        revokeAccountSessions(db,userId);
        db.prepare('DELETE FROM classroom_invitations WHERE classroom_id IN (SELECT id FROM classrooms WHERE owner_id=?)').run(userId);
        db.prepare('DELETE FROM device_pairings WHERE teacher_id=? AND classroom_id IS NULL').run(userId);
        if (revokePersonalGrants) {
          db.prepare('DELETE FROM grants WHERE user_id=?').run(userId);
          db.prepare('DELETE FROM classroom_join_requests WHERE user_id=?').run(userId);
        }
        for (const room of rooms) {
          const created = db.prepare(`INSERT OR IGNORE INTO classroom_takeovers
            (classroom_id,former_owner_id,requested_at) VALUES (?,?,?)`).run(room.id,userId,Date.now());
          if (created.changes) db.prepare('DELETE FROM classroom_transfers WHERE classroom_id=?').run(room.id);
          if (reclaimed.has(room.id)) {
            reclaimed.set(room.id,clearClassroomAccess(db,room.id));
            db.prepare('UPDATE classroom_takeovers SET reclaimed=1 WHERE classroom_id=?').run(room.id);
          }
        }
      } else {
        db.prepare('DELETE FROM classroom_transfers WHERE classroom_id IN (SELECT classroom_id FROM classroom_takeovers WHERE former_owner_id=? AND reclaimed=0)').run(userId);
        db.prepare('DELETE FROM classroom_takeovers WHERE former_owner_id=? AND reclaimed=0').run(userId);
      }
      recordAudit(db,actor,active?'teacher-unbanned':'teacher-banned',{
        userId,...(!active && {revokePersonalGrants,pendingClassroomIds:rooms.map(room=>room.id),reclaimedClassroomIds:[...reclaimed.keys()]}),
      });
      return true;
    });
    if (changed && !active) {
      hub.invalidateUser(userId);
      for (const [id,devices] of reclaimed) {
        hub.invalidateClassroom(id,'该班级已回收，等待新班主任接管');
        hub.invalidateDevices(devices);
      }
    }
    response.json({ok:true});
  });

  router.get('/platform/classroom-takeovers', (request,response)=>{
    requireRole(request,'platform_admin');
    const classrooms=db.prepare(`SELECT c.id,c.name,p.reclaimed,p.requested_at AS requestedAt,
      COALESCE(CASE WHEN er.user_id IS NULL THEN u.username END, e.email) AS formerAccount,
      d.name AS deviceName,
      COALESCE(CASE WHEN ter.user_id IS NULL THEN tu.username END,te.email) AS targetAccount
      FROM classroom_takeovers p JOIN classrooms c ON c.id=p.classroom_id AND c.owner_id=p.former_owner_id
      JOIN users u ON u.id=p.former_owner_id
      LEFT JOIN administrator_emails e ON e.user_id=u.id LEFT JOIN email_registered_users er ON er.user_id=u.id
      LEFT JOIN devices d ON d.classroom_id=c.id AND d.status='approved'
      LEFT JOIN classroom_transfers t ON t.id=p.transfer_id LEFT JOIN users tu ON tu.id=t.to_user
      LEFT JOIN administrator_emails te ON te.user_id=tu.id LEFT JOIN email_registered_users ter ON ter.user_id=tu.id
      WHERE c.status='active' ORDER BY p.requested_at,c.name`).all();
    response.json({classrooms});
  });

  router.post('/platform/classroom-takeovers/:id/assign', (request,response)=>{
    const actor = requireRole(request,'platform_admin');
    const account = loginIdentifier(request.body.account);
    transaction(db,()=>{
      const room=db.prepare(`SELECT c.id,c.name,p.former_owner_id AS formerOwner
        FROM classroom_takeovers p JOIN classrooms c ON c.id=p.classroom_id AND c.owner_id=p.former_owner_id
        WHERE c.id=? AND c.status='active'`).get(request.params.id);
      if (!room) throw new HttpError(404,'该班级当前无需接管');
      const target=findLoginAccount(db,account);
      if (!target?.active || target.role!=='teacher' || target.id===room.formerOwner) throw new HttpError(404,'找不到可接任的其他老师账号');
      // Also discard any transfer that predates a migrated ban.
      db.prepare('DELETE FROM classroom_transfers WHERE classroom_id=?').run(room.id);
      const transferId=randomUUID();
      db.prepare('INSERT INTO classroom_transfers (id,classroom_id,from_user,to_user,keep_members,keep_former,requested_at) VALUES (?,?,?,?,1,0,?)')
        .run(transferId,room.id,room.formerOwner,target.id,Date.now());
      db.prepare('UPDATE classroom_takeovers SET transfer_id=? WHERE classroom_id=?').run(transferId,room.id);
      recordAudit(db,actor,'classroom-takeover-assigned',{classroomId:room.id,classroom:room.name,targetId:target.id});
    });
    response.status(201).json({ok:true});
  });
  router.post('/server-protection/watch-limit', (request,response) => {
    const actor = requireRole(request,'platform_admin');
    const previous = hub.protectionStatus();
    if (!Object.hasOwn(request.body,'maxWatches') && !Object.hasOwn(request.body,'maxRelayWatches')) {
      throw new HttpError(400,'请填写总观看上限或中继观看上限');
    }
    const {maxWatches=previous.maxWatches,maxRelayWatches=previous.maxRelayWatches} = request.body;
    validateWatchLimit(maxWatches);
    if (maxRelayWatches !== null && (!Number.isSafeInteger(maxRelayWatches) || maxRelayWatches < 0)) {
      throw new HttpError(400,'中继观看上限须为非负整数，或选择不限');
    }
    transaction(db, () => {
      db.prepare('INSERT INTO platform_watch_limit VALUES (1,?) ON CONFLICT(id) DO UPDATE SET max_watches=excluded.max_watches').run(maxWatches);
      db.prepare('INSERT INTO platform_relay_watch_limit VALUES (1,?) ON CONFLICT(id) DO UPDATE SET max_watches=excluded.max_watches').run(maxRelayWatches);
      recordAudit(db, actor, 'platform-watch-limit', { maxWatches,maxRelayWatches });
    });
    response.json(hub.protectionStatus());
  });
  router.get(['/platform/audit','/watch-audit'], (request,response) => {
    const watching = request.path === '/watch-audit';
    requireRole(request,'platform_admin');
    const page = Math.max(1,Math.min(100000,Number.parseInt(request.query.page,10)||1));
    const condition = watching ? "action IN ('watch-requested','watch-connected','watch-ended')" : "action NOT IN ('watch-requested','watch-connected','watch-ended')";
    response.json({ page, total:db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE ${condition}`).get().n, records:db.prepare(`SELECT id,actor_name AS actor,action,detail,created_at AS createdAt FROM audit_log WHERE ${condition} ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET ?`).all((page-1)*50)
      .map(record => ({...record,actor:redactAccountEmails(record.actor)})) });
  });
  router.get('/announcements', (request,response) => {
    requireRole(request,'platform_admin','teacher');
    response.json({ announcements:db.prepare(`SELECT id,title,body,published,updated_at AS updatedAt FROM announcements ${request.user.role === 'platform_admin' ? '' : 'WHERE published=1'} ORDER BY updated_at DESC LIMIT 100`).all() });
  });
  router.post('/platform/announcements', (request,response) => {
    const actor = requireRole(request,'platform_admin');
    const { action,id } = request.body;
    if (action === 'delete') {
      transaction(db,()=>{
        if (!db.prepare('DELETE FROM announcements WHERE id=?').run(typeof id==='string'?id:'').changes) throw new HttpError(404,'公告不存在');
        recordAudit(db,actor,'announcement-delete',{id});
      });
    } else if (action === 'save') {
      const title = text(request.body.title,'公告标题',1,100), body=text(request.body.body,'公告内容',1,4000);
      if (typeof request.body.published !== 'boolean') throw new HttpError(400,'请选择发布状态');
      transaction(db,()=>{
        const now=Date.now(), target=id||randomUUID();
        if(id) {
          if(!db.prepare('UPDATE announcements SET title=?,body=?,published=?,updated_at=? WHERE id=?').run(title,body,request.body.published?1:0,now,target).changes) throw new HttpError(404,'公告不存在');
        } else db.prepare('INSERT INTO announcements VALUES (?,?,?,?,?,?)').run(target,title,body,request.body.published?1:0,now,now);
        recordAudit(db,actor,'announcement-save',{id:target,title,published:request.body.published});
      });
    } else throw new HttpError(400,'无效公告操作');
    response.json({ok:true});
  });
  return router;
}
