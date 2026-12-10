import { Router, raw } from 'express';
import { randomUUID } from 'node:crypto';
import { HttpError, text } from './auth.js';
import { authorizedClassroom } from './teachers.js';
import { validateScreenshot } from './screenshot-image.js';

export function messageRoutes(database, hub) {
  const router = Router();
  function publicMessage(id) {
    return database.prepare('SELECT id, kind, status, created_at AS createdAt FROM messages WHERE id = ?').get(id);
  }
  function deliver(request, response, content) {
    const classroom = authorizedClassroom(database, request.user, request.params.id);
    const previous = database.prepare('SELECT id, classroom_id, kind FROM messages WHERE user_id = ? AND client_key = ?').get(request.user.id, content.clientKey);
    if (previous) {
      if (previous.classroom_id !== classroom.id || previous.kind !== content.kind) throw new HttpError(409, '消息标识已用于其他消息');
      return response.status(202).json({ message: publicMessage(previous.id) });
    }
    const device = database.prepare("SELECT id FROM devices WHERE classroom_id = ? AND status = 'approved'").get(classroom.id);
    if (!device || !hub.isOnline(device.id)) throw new HttpError(409, '学生端离线，发送失败，请在线后重新发送');
    if (content.kind === 'image' && !hub.canDisplayImage(device.id)) throw new HttpError(409, '该学生端版本还不支持接收截图');
    if (content.displaySeconds && !hub.canTimeImage(device.id)) throw new HttpError(409, '该学生端版本还不支持定时关闭截图，可选择手动关闭后发送');
    hub.assertDeliveryCapacity(device.id, content.audio?.length ?? content.image?.length ?? Buffer.byteLength(content.text));
    const id = randomUUID();
    database.prepare(`INSERT INTO messages (id, classroom_id, device_id, user_id, client_key, kind, text, audio, mime, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(id, classroom.id, device.id, request.user.id, content.clientKey, content.kind, content.text ?? null, content.audio ?? null, content.mime ?? null, Date.now());
    const markUnknown = () => database.prepare("UPDATE messages SET status = 'unknown', audio = NULL WHERE id = ? AND status = 'pending'").run(id);
    const notification = content.kind === 'image'
      ? {type:'image-notification', id, mime:content.mime, imageBase64:content.image.toString('base64'),
          ...(content.displaySeconds && {displaySeconds:content.displaySeconds})}
      : {type:'notification', id, kind:content.kind, ...(content.kind === 'voice' ? {audioBase64:content.audio.toString('base64'), mime:content.mime} : {text:content.text})};
    if (!hub.send(device.id, notification, markUnknown)) markUnknown();
    response.status(202).json({ message: publicMessage(id) });
  }
  router.post('/classrooms/:id/messages', (request, response) => {
    deliver(request, response, {
      kind: 'text',
      clientKey: text(request.body.clientMessageId, '消息标识', 10, 100),
      text: text(request.body.text, '弹幕文字', 1, 200),
    });
  });
  let uploads = 0;
  function acceptMediaUpload(request, response, next) {
    authorizedClassroom(database, request.user, request.params.id);
    if (uploads >= 8) throw new HttpError(429, '媒体上传繁忙，请稍后再发送');
    uploads++;
    let released = false;
    function release() { if (!released) { released = true; uploads--; } }
    response.once('finish', release);
    response.once('close', release);
    next();
  }
  router.post('/classrooms/:id/messages/voice', acceptMediaUpload, raw({ type: 'audio/*', limit: '5mb' }), (request, response) => {
    const audio = request.body;
    const mime = request.headers['content-type']?.split(';')[0];
    if (!Buffer.isBuffer(audio) || audio.length < 12) throw new HttpError(400, '请上传完整的语音文件');
    const validFormat = {
      'audio/webm': audio.subarray(0, 4).toString('hex') === '1a45dfa3',
      'audio/ogg': audio.subarray(0, 4).toString() === 'OggS',
      'audio/mp4': audio.subarray(4, 8).toString() === 'ftyp',
      'audio/wav': audio.subarray(0, 4).toString() === 'RIFF' && audio.subarray(8, 12).toString() === 'WAVE',
    };
    if (!validFormat[mime]) throw new HttpError(400, '不支持的语音格式，请使用浏览器录音');
    deliver(request, response, { kind: 'voice', clientKey: text(request.headers['x-message-id'], '消息标识', 10, 100), audio, mime });
  });
  router.post('/classrooms/:id/messages/image', acceptMediaUpload, raw({type:['image/png','image/jpeg'], limit:'5mb'}), (request, response) => {
    const mime = request.headers['content-type']?.split(';')[0];
    validateScreenshot(request.body, mime);
    const duration = request.headers['x-image-display-seconds'];
    if (duration !== undefined && (!/^[1-9][0-9]{0,3}$/.test(duration) || Number(duration) > 3600)) {
      throw new HttpError(400, '截图显示时长须为 1 至 3600 秒');
    }
    deliver(request, response, {kind:'image', clientKey:text(request.headers['x-message-id'], '消息标识', 10, 100),
      image:request.body, mime, displaySeconds:duration === undefined ? undefined : Number(duration)});
  });
  router.get('/messages/:id', (request, response) => {
    if (!request.user) throw new HttpError(401, '请先登录');
    const message = database.prepare('SELECT classroom_id FROM messages WHERE id = ? AND user_id = ?').get(request.params.id, request.user.id);
    if (!message) throw new HttpError(404, '消息不存在');
    authorizedClassroom(database, request.user, message.classroom_id);
    response.json({ message: publicMessage(request.params.id) });
  });
  return router;
}
