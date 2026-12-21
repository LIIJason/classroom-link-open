import express from 'express';
import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { HttpError, hashToken, newToken, requireRole, sessionUser } from './auth.js';

// Isolated expiring synthetic-media rooms. No access to classroom signals.
export function createCapacityLab(database, options) {
  const router = express.Router();
  const rooms=new Map();let group;
  const current = id => {
    for(const [key,room] of rooms)if(Date.now()>=room.expiresAt)rooms.delete(key);
    if(group&&Date.now()>=group.expiresAt)group=undefined;
    return id?rooms.get(id):rooms.values().next().value;
  };
  function newRoom(groupId){
    const sender=newToken(),receiver=newToken(),room={id:randomUUID(),groupId,expiresAt:Date.now()+60*60000,stopped:false,phase:null,seats:{sender:{hash:hashToken(sender),queue:[],seq:0},receiver:{hash:hashToken(receiver),queue:[],seq:0}}};
    rooms.set(room.id,room);const link=token=>`/capacity-lab.html#room=${room.id}&ticket=${token}`;
    return {room,links:{id:room.id,expiresAt:room.expiresAt,senderUrl:link(sender),receiverUrl:link(receiver)}};
  }
  router.use((request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (request.method !== 'GET' && (request.headers['x-classroom-request'] !== '1'
      || (request.headers.origin && request.headers.origin !== (options.publicOrigin ?? `${request.protocol}://${request.get('host')}`)))) throw new HttpError(403, '请求来源不正确');
    next();
  });
  router.post('/rooms', (request, response) => {
    request.user = sessionUser(database, request);
    requireRole(request, 'platform_admin');
    if (current()) throw new HttpError(409, '已有压测会话，请先结束或等待过期');
    response.status(201).json(newRoom().links);
  });
  router.post('/groups',(request,response)=>{
    requireRole({user:sessionUser(database,request)},'platform_admin');
    if(current())throw new HttpError(409,'已有压测会话，请先结束');
    const {shards,countPerShard,duration}=request.body;
    if(!Number.isInteger(shards)||shards<1||shards>10||!Number.isInteger(countPerShard)||countPerShard<1||countPerShard>25||shards*countPerShard>100||!Number.isInteger(duration)||duration<30||duration>1800)throw new HttpError(400,'无效分布式压测参数');
    group={id:randomUUID(),expiresAt:Date.now()+60*60000,shards:[],countPerShard,duration};
    const links=[];for(let i=0;i<shards;i++){const created=newRoom(group.id);group.shards.push(created.room.id);links.push(created.links);}
    response.status(201).json({id:group.id,expiresAt:group.expiresAt,shards:links});
  });
  router.use('/groups/:id',(request,_response,next)=>{
    requireRole({user:sessionUser(database,request)},'platform_admin');current();
    if(!group||group.id!==request.params.id)throw new HttpError(404,'压测组不存在或已过期');next();
  });
  router.get('/groups/:id/status',(_request,response)=>{
    response.json({id:group.id,expiresAt:group.expiresAt,startedAt:group.startedAt,shards:group.shards.map(id=>{const room=rooms.get(id);return {id,present:!!room,stopped:room?.stopped,phase:room?.phase,joined:{sender:!!room?.seats.sender.client,receiver:!!room?.seats.receiver.client},reports:{sender:room?.seats.sender.report,receiver:room?.seats.receiver.report}};})});
  });
  router.post('/groups/:id/start',(request,response)=>{
    if(group.startedAt)throw new HttpError(409,'压测组已开始');
    const transport=request.body.transport??'udp';if(!['udp','tcp','both'].includes(transport))throw new HttpError(400,'无效中继协议');
    if(!options.turnSecret||!options.turnUrls?.some(url=>transport==='both'||url.includes(`transport=${transport}`)))throw new HttpError(409,'未配置中继');
    const members=group.shards.map(id=>rooms.get(id));
    if(members.some(room=>!room||room.stopped||!room.seats.sender.client||!room.seats.receiver.client))throw new HttpError(409,'各分片两端尚未全部加入');
    for(const room of members){room.phase={id:randomUUID(),count:group.countPerShard,duration:group.duration,policy:'relay',preference:'maintain-resolution',transport};deliver(room,'sender',{type:'phase',phase:room.phase});deliver(room,'receiver',{type:'phase',phase:room.phase});}
    response.json({ok:true});
  });
  router.post('/groups/:id/begin',(_request,response)=>{
    const members=group.shards.map(id=>rooms.get(id));
    if(members.some(room=>!room||room.stopped||!room.phase||![room.seats.sender,room.seats.receiver].every(seat=>seat.report?.phaseId===room.phase.id&&seat.report.rows?.length===room.phase.count&&seat.report.rows.every(row=>row.state==='connected'))))throw new HttpError(409,'各分片媒体尚未全部连接');
    group.startedAt??=Date.now()+3000;for(const room of members)room.phase.startedAt=group.startedAt;
    response.json({startedAt:group.startedAt});
  });
  router.post('/groups/:id/stop',(_request,response)=>{for(const id of group.shards){const room=rooms.get(id);if(room)room.stopped=true;}response.json({ok:true});});
  router.post('/groups/:id/release',(_request,response)=>{for(const id of group.shards)rooms.delete(id);group=undefined;response.json({ok:true});});
  router.use('/rooms/:id', (request, _response, next) => {
    const active = current(request.params.id);
    const ticket = request.headers['x-capacity-ticket'];
    if (!active || active.id !== request.params.id || typeof ticket !== 'string' || ticket.length > 128) throw new HttpError(401, '压测链接无效或已过期');
    const role = Object.keys(active.seats).find(role => active.seats[role].hash === hashToken(ticket));
    if (!role) throw new HttpError(401, '压测链接无效或已过期');
    const seat = active.seats[role];
    if (!seat.window || seat.window < Date.now() - 60_000) { seat.window = Date.now(); seat.requests = 0; }
    if (++seat.requests > 1000) throw new HttpError(429, '压测请求过于频繁');
    const client = request.headers['x-capacity-client'];
    if (typeof client !== 'string' || !/^[a-zA-Z0-9-]{16,64}$/.test(client)) throw new HttpError(400, '缺少浏览器标识');
    if (seat.client && seat.client !== client) throw new HttpError(409, '此链接已在另一浏览器加入');
    request.lab = { room: active, seat, role, client };
    next();
  });
  router.post('/rooms/:id/join', (request, response) => {
    const { room, seat, role, client } = request.lab;
    if (room.stopped) throw new HttpError(409, '压测已结束');
    seat.client = client;
    const username = `${Math.floor(room.expiresAt / 1000)}:capacity-${room.id}`;
    const iceServers = [];
    if (options.stunUrl) iceServers.push({ urls: options.stunUrl.split(',').map(url=>url.trim()).filter(Boolean) });
    if (options.turnSecret && options.turnUrls?.length) iceServers.push({ urls: options.turnUrls, username, credential: createHmac('sha1', options.turnSecret).update(username).digest('base64') });
    response.json({ role, expiresAt: room.expiresAt, serverTime: Date.now(), iceServers });
  });
  router.use('/rooms/:id', (request, _response, next) => {
    if (!request.lab.seat.client) throw new HttpError(409, '请先加入压测');
    next();
  });
  const deliver = (active, role, message) => {
    const seat = active.seats[role];
    if (seat.queue.length >= 600 || seat.queue.reduce((sum, item) => sum + JSON.stringify(item).length, 0) + JSON.stringify(message).length > 2_000_000) throw new HttpError(429, '信令积压，请结束后重新创建压测');
    seat.queue.push({ ...message, seq: ++seat.seq });
  };
  router.get('/rooms/:id/events', (request, response) => {
    const { room, seat } = request.lab;
    const after = Number(request.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0 || after > seat.seq) throw new HttpError(400, '无效游标');
    seat.queue = seat.queue.filter(message => message.seq > after);
    response.json({ events: seat.queue, serverTime: Date.now(), stopped: room.stopped, joined: { sender: !!room.seats.sender.client, receiver: !!room.seats.receiver.client }, phase: room.phase, reports: { sender: room.seats.sender.report, receiver: room.seats.receiver.report } });
  });
  router.post('/rooms/:id/start', (request, response) => {
    const { room, role } = request.lab;
    if (role !== 'sender') throw new HttpError(403, '仅发送端可以启动压测');
    const { count, duration, policy, preference } = request.body;
    const transport = request.body.transport ?? 'both';
    if(room.groupId)throw new HttpError(409,'分布式压测由协调端统一启动');
    if (!Number.isInteger(count) || count < 1 || count > 50 || !Number.isInteger(duration) || duration < 30 || duration > 1800 || !['relay', 'all'].includes(policy) || !['maintain-resolution', 'maintain-framerate'].includes(preference) || !['both', 'udp', 'tcp'].includes(transport)) throw new HttpError(400, '无效压测参数');
    if (room.stopped || !room.seats.receiver.client) throw new HttpError(409, '接收端尚未准备或会话已结束');
    if (policy === 'relay' && (!options.turnSecret || !options.turnUrls?.some(url => transport === 'both' || url.includes(`transport=${transport}`)))) throw new HttpError(409, '当前服务未配置所选中继协议');
    const phase = { id: randomUUID(), count, duration, policy, preference, transport };
    // Each phase starts only after both browsers release the preceding peers.
    room.phase = phase;
    deliver(room, 'receiver', { type: 'phase', phase });
    response.json({ phase });
  });
  router.post('/rooms/:id/signals', (request, response) => {
    const { room, role } = request.lab;
    if (room.stopped) throw new HttpError(409, '压测已结束');
    const messages = request.body.messages;
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 20) throw new HttpError(400, '无效信令');
    for (const message of messages) {
      if (!message || message.phaseId !== room.phase?.id || !Number.isInteger(message.index) || message.index < 0 || message.index >= room.phase.count) throw new HttpError(400, '无效压测连接');
      if (message.type === 'candidate') {
        if (!message.candidate || typeof message.candidate.candidate !== 'string' || message.candidate.candidate.length > 8192) throw new HttpError(400, '无效候选');
      } else if (message.type === (role === 'sender' ? 'offer' : 'answer')) {
        if (message.description?.type !== message.type || typeof message.description.sdp !== 'string' || message.description.sdp.length > 48000) throw new HttpError(400, '无效媒体描述');
      } else throw new HttpError(400, '不支持的信令');
    }
    for (const message of messages) deliver(room, role === 'sender' ? 'receiver' : 'sender', { type: message.type, index: message.index, phaseId: message.phaseId, ...(message.type === 'candidate' ? { candidate: message.candidate } : { description: message.description }) });
    response.json({ ok: true });
  });
  router.post('/rooms/:id/begin', (request, response) => {
    const { room, role } = request.lab;
    if (role !== 'sender' || room.stopped || !room.phase) throw new HttpError(409, '当前不可开始计时');
    if(room.groupId)return response.json({startedAt:room.phase.startedAt??null});
    if (room.seats.sender.report?.phaseId !== room.phase.id || room.seats.receiver.report?.phaseId !== room.phase.id
      || ![room.seats.sender, room.seats.receiver].every(seat => seat.report?.rows?.length === room.phase.count && seat.report.rows.every(row => row.state === 'connected'))) throw new HttpError(409, '两端连接尚未全部就绪');
    room.phase.startedAt ??= Date.now();
    response.json({ startedAt: room.phase.startedAt });
  });
  router.post('/rooms/:id/report', (request, response) => {
    const { room, seat } = request.lab;
    const report = request.body;
    if (JSON.stringify(report).length > 48000 || report.phaseId !== room.phase?.id || !Array.isArray(report.rows) || report.rows.length > room.phase.count) throw new HttpError(400, '无效统计');
    seat.report = { ...report, receivedAt: Date.now() };
    response.json({ ok: true });
  });
  router.post('/rooms/:id/stop', (request, response) => {
    request.lab.room.stopped = true;
    response.json({ ok: true });
  });
  router.post('/rooms/:id/upload', (request, response, next) => {
    const { room, role, seat } = request.lab;
    if (role !== 'sender') throw new HttpError(403, '仅发送端可以测速');
    if (!room.stopped) throw new HttpError(409, '先结束媒体会话再测速');
    if (!request.is('application/octet-stream')) throw new HttpError(415, '测速需要二进制测试数据');
    const length = Number(request.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || length > 8 * 1024 * 1024) throw new HttpError(413, '单次测速数据不得超过8MiB');
    if ((seat.uploadBytes ?? 0) + length > 80 * 1024 * 1024) throw new HttpError(429, '本会话测速额度已用完');
    // Reserve before reading so concurrent/aborted requests cannot bypass quota.
    seat.uploadBytes = (seat.uploadBytes ?? 0) + length;
    const start = performance.now(); let bytes = 0;
    const timer = setTimeout(() => request.destroy(), 60000);
    request.once('close', () => clearTimeout(timer));
    request.on('data', chunk => { bytes += chunk.length; if (bytes > length) request.destroy(); });
    request.once('error', next);
    request.once('end', () => {
      clearTimeout(timer);
      if (bytes !== length) return next(new HttpError(400, '测试数据长度不符'));
      response.json({ bytes, receiveMs: performance.now() - start });
    });
  });
  router.post('/rooms/:id/release', (request, response) => {
    if (request.lab.role !== 'sender') throw new HttpError(403, '仅发送端可以释放会话');
    rooms.delete(request.lab.room.id);
    response.json({ ok: true });
  });
  return router;
}
