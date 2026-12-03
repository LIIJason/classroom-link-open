import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import WebSocket from 'ws';
import {chromium} from 'playwright';
import {setup} from './helpers.js';

test('管理接口、设备凭据、跨站请求、路径穿越和SQL输入边界均拒绝越权',async t=>{
  const {platform,school,client,origin}=await setup(t);
  const admin=await school('boundary-admin','安全边界学校');
  for(const path of ['/platform/schools','/platform/releases','/platform/audit','/diagnostics','/security/email','/operations','/devices/update'])assert.equal((await client()(path)).status,401);
  for(const path of ['/platform/schools','/platform/releases','/platform/audit','/operations'])assert.equal((await admin(path)).status,403);
  for(const path of ['/api/devices/update?version=0.4.0','/api/devices/me']){
    const response=await fetch(origin+path,{headers:{Authorization:'Bearer invalid-token'}});assert.equal(response.status,401);
  }
  const csrf=await fetch(origin+'/api/platform/announcements',{method:'POST',headers:{Cookie:platform.cookie,Origin:'https://hostile.example','Content-Type':'application/json','X-Classroom-Request':'1'},body:JSON.stringify({action:'save',title:'attack',body:'attack',published:true})});assert.equal(csrf.status,403);
  const form=await fetch(origin+'/api/platform/announcements',{method:'POST',headers:{Cookie:platform.cookie,'Content-Type':'application/x-www-form-urlencoded'},body:'action=save&title=attack'});assert.equal(form.status,403);
  const traversal=await fetch(origin+'/api/downloads/..%2f.env');assert.equal(traversal.status,404);
  const query=await client()('/schools/search?q='+encodeURIComponent("' OR 1=1;--"));assert.equal(query.status,200);assert.equal(query.body.schools.length,0);
  const socket=new WebSocket(origin.replace('http:','ws:')+'/socket',{headers:{Cookie:admin.cookie,Origin:'https://hostile.example'}});socket.on('error',()=>{});
  const rejected=await new Promise(resolve=>socket.on('unexpected-response',(_req,response)=>{response.resume();socket.terminate();resolve(response.statusCode);}));assert.equal(rejected,403);
  const headers=await fetch(origin+'/api/health');assert.ok(headers.headers.get('content-security-policy').includes("frame-ancestors 'none'"));assert.equal(headers.headers.get('x-content-type-options'),'nosniff');
});

test('公告中的HTML和脚本作为文本展示，不触发浏览器脚本执行',async t=>{
  const {platform,school,origin}=await setup(t),admin=await school('xss-admin','文本安全学校');
  const attack='<img src=x onerror="window.classroomInjected=1"><script>window.classroomInjected=1</script>';
  await platform('/platform/announcements',{action:'save',title:'HTML显示测试',body:attack,published:true});
  const browser=await chromium.launch({channel:'msedge',headless:true});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([{name:'classroom_session',value:admin.cookie.slice('classroom_session='.length),url:origin,httpOnly:true,sameSite:'Strict'}]);
  const page=await context.newPage();await page.goto(origin+'/#announcements');await page.getByRole('heading',{name:'HTML显示测试',exact:true}).waitFor();
  assert.equal(await page.locator('.announcement-body').textContent(),attack);assert.equal(await page.evaluate(()=>window.classroomInjected),undefined);assert.equal(await page.locator('.announcement-body img').count(),0);
});
