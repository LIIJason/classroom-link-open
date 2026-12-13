import protocol from '../student/protocol.cjs';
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
    const viewingSessions = [];
    let devices = 0;
    for (let group = 0; group < 10; group++) {
      const teacher = client('192.0.2.'+(group+1));
      const username = 'load-teacher-'+group;
      const {userId} = await teacher('/teachers/register',{username,password,confirmPassword:password});
      await teacher('/login',{username,password});
      const bindings = [];
      for (let number = 0; number < 45; number++) {
        const index=group*45+number;
        const endpoint=client((index<225?'198.51.100.':'203.0.113.')+(index%225+1));
        const proof=randomBytes(32).toString('base64url'),code=randomBytes(32).toString('base64url');
        await endpoint('/device-pairings/start',{protocol,proof,code,name:'模拟设备 '+(index+1)});
        await teacher('/device-pairings/scan',{code,name:'模拟班级 '+(index+1)});
        const {classroomId}=await endpoint('/device-pairings/confirm',{proof,teacherId:userId});
        bindings.push({classroomId,proof});
      }
      await Promise.all(bindings.map(binding=>connect({Authorization:'Bearer '+binding.proof})));
      devices += bindings.length;
      for (const {classroomId} of bindings.slice(0,10)) {
        await connect({Cookie:teacher.cookie,Origin:origin},classroomId);
        viewingSessions.push({teacher,classroomId});
      }
      console.log('模拟接入 '+devices+' 台设备，'+viewingSessions.length+' 个观看信令会话');
    }
    const latency = [];
    for (const {teacher,classroomId} of viewingSessions) {
        const start = performance.now();
        const { message } = await teacher(`/classrooms/${classroomId}/messages`, { clientMessageId: randomUUID(), text: '模拟容量验证通知' });
        let received = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          if ((await teacher(`/messages/${message.id}`)).message.status === 'received') { received = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!received) throw new Error('模拟设备未确认接收通知');
        latency.push(performance.now() - start);
    }
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    const measurements = once(child, 'message');
    child.send({ type: 'metrics' });
    const [metrics] = await measurements;
    latency.sort((first, second) => first - second);
    const report = {
      measuredAt: new Date().toISOString(), environment: `local ${process.platform} ${process.arch}, Node ${process.version}`,
      scope: '模拟设备在线、观看信令和文字确认，不包含屏幕编码、音频、TURN中继或真实媒体流量',
      devices, viewers: viewingSessions.length, connectionsStillOpen: sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length,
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
