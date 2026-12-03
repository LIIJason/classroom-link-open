import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createApplication } from '../server/app.js';

if (process.argv.includes('--server')) {
  const application = await createApplication({ databasePath: ':memory:', adminUsername: 'load-platform', adminPassword: process.env.LOAD_PASSWORD, trustProxy: 1 });
  let peakRss = process.memoryUsage().rss;
  const sampling = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 100);
  application.server.listen(0, '127.0.0.1', () => process.send({ type: 'ready', port: application.server.address().port }));
  process.on('message', async (message) => {
    if (message.type === 'metrics') process.send({ type: 'metrics', peakRss, memory: process.memoryUsage(), cpu: process.cpuUsage() });
    if (message.type === 'stop') { clearInterval(sampling); await application.close(); process.exit(0); }
  });
} else {
  const password = randomBytes(24).toString('hex');
  const child = fork(fileURLToPath(import.meta.url), ['--server'], { env: { ...process.env, LOAD_PASSWORD: password }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const sockets = [];
  try {
    const [ready] = await once(child, 'message');
    const origin = `http://127.0.0.1:${ready.port}`;
    const started = performance.now();
    function client(address) {
      const request = async (route, body) => {
        const response = await fetch(`${origin}/api${route}`, {
          method: body ? 'POST' : 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', 'X-Forwarded-For': address, ...(request.cookie ? { Cookie: request.cookie } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        const cookie = response.headers.get('set-cookie');
        if (cookie) request.cookie = cookie.split(';')[0];
        const result = await response.json();
        if (!response.ok) throw new Error(`${route} 返回 ${response.status}，${result.message}`);
        return result;
      };
      return request;
    }
    async function connect(headers, classroomId) {
      const socket = new WebSocket(origin.replace('http:', 'ws:') + '/socket', { headers });
      sockets.push(socket);
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('模拟连接超时')), 10_000);
        socket.on('error', reject);
        socket.on('message', (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.type === 'notification') socket.send(JSON.stringify({ type: 'ack', messageId: message.id, status: 'received' }));
          if (message.type === 'ready') {
            if (classroomId) socket.send(JSON.stringify({ type: 'watch', classroomId }));
            else { clearTimeout(timeout); resolve(socket); }
          }
          if (message.type === 'watch-start' && classroomId) { clearTimeout(timeout); resolve(socket); }
          if (message.type === 'error') { clearTimeout(timeout); reject(new Error(message.message)); }
        });
      });
    }
    const platform = client('192.0.2.1');
    await platform('/login', { username: 'load-platform', password });
    const schools = [];
    let devices = 0;
    let viewers = 0;
    for (let schoolNumber = 1; schoolNumber <= 10; schoolNumber++) {
      const address = `198.51.100.${schoolNumber}`;
      const administrator = client(address);
      const username = `school-${schoolNumber}`;
      const application = await administrator('/school-applications', { schoolName: `模拟学校 ${schoolNumber}`, region: '模拟测试地区', contact: '测试人员', phone: '13800138000', username, password });
      await platform(`/school-applications/${application.schoolId}/decision`, { decision: 'approved' });
      await administrator('/login', { username, password });
      const classrooms = [];
      const deviceApplications = [];
      for (let number = 1; number <= 45; number++) {
        const classroom = await administrator('/classrooms', { name: `班级 ${number}` });
        classrooms.push(classroom);
        deviceApplications.push(await client(address)('/devices/apply', { schoolId: application.schoolId, classroomId: classroom.id, name: `模拟设备 ${number}` }));
      }
      await administrator('/devices/approval', { deviceIds: deviceApplications.map((device) => device.id), replace: false });
      await Promise.all(deviceApplications.map((device) => connect({ Authorization: `Bearer ${device.token}` })));
      devices += deviceApplications.length;
      const invite = await administrator('/school/invite');
      const teachers = [];
      for (let number = 1; number <= 10; number++) {
        const teacher = client(address);
        const teacherUsername = `teacher-${schoolNumber}-${number}`;
        const result = await teacher('/teachers/register', { inviteToken: invite.token, username: teacherUsername, name: `测试老师 ${number}`, password });
        const classroom = classrooms[number - 1];
        await administrator(`/teachers/${result.userId}/authorization`, { active: true, classroomIds: [classroom.id] });
        await teacher('/login', { username: teacherUsername, password });
        await connect({ Cookie: teacher.cookie, Origin: origin }, classroom.id);
        viewers++;
        teachers.push({ teacher, classroom });
      }
      schools.push({ administrator, classrooms, teachers });
      console.log(`模拟接入 ${schoolNumber} 所学校，${devices} 台设备，${viewers} 个观看信令会话`);
    }
    const latency = [];
    for (const school of schools) {
      for (const { teacher, classroom } of school.teachers) {
        const start = performance.now();
        const { message } = await teacher(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '模拟容量验证通知' });
        let received = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          if ((await teacher(`/messages/${message.id}`)).message.status === 'received') { received = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!received) throw new Error('模拟设备未确认接收通知');
        latency.push(performance.now() - start);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    const measurements = once(child, 'message');
    child.send({ type: 'metrics' });
    const [metrics] = await measurements;
    latency.sort((first, second) => first - second);
    const report = {
      measuredAt: new Date().toISOString(), environment: `local ${process.platform} ${process.arch}, Node ${process.version}`,
      scope: '模拟设备在线、观看信令和文字确认，不包含屏幕编码、音频、TURN中继或真实媒体流量',
      schools: schools.length, devices, viewers, connectionsStillOpen: sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length,
      confirmedTextMessages: latency.length, textConfirmationP95Ms: Math.round(latency[Math.ceil(latency.length * .95) - 1]),
      elapsedSeconds: Math.round((performance.now() - started) / 1000), serverPeakRssMiB: Math.round(metrics.peakRss / 1024 / 1024),
      limitations: '结果来自本机模拟，Ubuntu 2核2GiB服务器、真实媒体与校外网络需要另外实测。',
    };
    await mkdir('.data/qa', { recursive: true });
    await writeFile('.data/qa/connection-load.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    for (const socket of sockets) socket.terminate();
    const exited = once(child, 'exit');
    child.send({ type: 'stop' });
    await exited;
  }
}
