import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { randomUUID } from 'node:crypto';

const environment = parseEnv(await readFile('.data/deploy/server.env', 'utf8'));
const fixture = JSON.parse(await readFile('.data/deploy/cloud-fixture.json', 'utf8'));
const origin = `https://${environment.DOMAIN}`;
let cookie;
async function api(path, body, status = 200) {
  const response = await fetch(`${origin}/api${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const incoming = response.headers.get('set-cookie');
  if (incoming) cookie = incoming.split(';')[0];
  const result = await response.json();
  if (response.status !== status) throw new Error(`云端班级验收 ${path} 返回 ${response.status}: ${result.message ?? ''}`);
  return result;
}
await api('/login', { username: fixture.username, password: fixture.password });
const name = `班级管理验收（测试 ${randomUUID().slice(0, 8)}）`;
const classroom = await api('/classrooms', { name }, 201);
const manage = (action, extra = {}) => api(`/classrooms/${classroom.id}/manage`, { action, ...extra });
await manage('rename', { name: name + '改名' });
await manage('pause');
const paused = (await api('/classrooms')).classrooms.find((entry) => entry.id === classroom.id);
if (paused?.status !== 'paused') throw new Error('云端停用状态不符');
await api(`/classrooms/${classroom.id}/messages`, { text: '不会投递的停用测试', clientMessageId: randomUUID() }, 404);
await manage('resume');
await manage('delete');
if (!(await api('/classrooms/deleted')).classrooms.some((entry) => entry.id === classroom.id)) throw new Error('回收列表未显示测试班级');
await manage('restore');
const restored = (await api('/classrooms')).classrooms.find((entry) => entry.id === classroom.id);
if (restored?.name !== name + '改名' || restored.deviceId) throw new Error('恢复结果不符');
await manage('delete');
const report = { measuredAt: new Date().toISOString(), strictHttps: true, renamePauseResumeDeleteRestore: true, pausedNotificationRejected: true, classroomId: classroom.id, note: '仅操作本脚本新建的测试班级，最终留在已删除班级列表；未绑定设备或老师，未操作真实班级。' };
await mkdir('.data/qa', { recursive: true });
await writeFile('.data/qa/classroom-management-cloud.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
