import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { setup } from './helpers.js';

const publicOrigin = 'https://classroom.example';
const password = 'registration-test-password';
const registration = username => ({username,password,confirmPassword:password});

function provider(request) {
  return { publicOrigin, registrationVerification: {siteKey:'qa-site',secretKey:'qa-secret',request} };
}

function validation(overrides = {}) {
  return Response.json({
    success:true, hostname:'classroom.example', action:'teacher_registration',
    challenge_ts:new Date().toISOString(), ...overrides,
  });
}

test('人机验证按来源触发，每次验证仅放行一次注册，并保留硬限流', async t => {
  let checks=0;
  const {client,application}=await setup(t,{...provider(async(url,{body})=>{
    checks++;
    assert.equal(url,'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(body.get('secret'),'qa-secret');
    switch(body.get('response')){
      case 'invalid': return validation({success:false});
      case 'expired': return validation({challenge_ts:new Date(Date.now()-310_000).toISOString()});
      case 'wrong-host': return validation({hostname:'other.example'});
      case 'wrong-action': return validation({action:'login'});
      case 'provider-error': return new Response(null,{status:503});
      default: return validation();
    }
  }),emailRegistration:true,sendAccountMail:async()=>{throw new Error('fixture mail relay unavailable');}});
  const teacher=client();
  const post=(name,token)=>teacher('/teachers/register',{...registration(name),verificationToken:token});
  const metadata=await teacher('/account-registration');
  assert.deepEqual(metadata.body.verification,{siteKey:'qa-site',origin:'https://challenges.cloudflare.com',action:'teacher_registration'});
  assert.ok(!JSON.stringify(metadata.body).includes('qa-secret'));
  assert.equal((await teacher('/account-registration/email',{email:'mail-unavailable@example.com'})).status,502);
  for(let n=0;n<5;n++)assert.equal((await post('ordinary-'+n)).status,201);
  assert.equal(checks,0);
  assert.equal((await post('challenge-needed')).body.code,'registration-verification-required');
  assert.equal(checks,0);
  for(const token of ['invalid','expired','wrong-host','wrong-action']){
    assert.equal((await post('challenge-'+token,token)).status,403);
  }
  assert.equal((await post('challenge-outage','provider-error')).status,503);
  assert.equal(application.database.prepare("SELECT count(*) AS total FROM users WHERE role='teacher'").get().total,5);
  const results=await Promise.all([post('race-one','single-use'),post('race-two','single-use')]);
  assert.deepEqual(results.map(result=>result.status).sort(),[201,403]);
  assert.equal(checks,6);
  assert.equal((await post('second-teacher')).status,403);
  assert.equal((await post('second-teacher','second-token')).status,201);
  assert.equal((await post('repeat-token','second-token')).status,403);
  for(let i=0;i<13;i++)assert.equal((await post('another-'+i,'teacher-token-'+i)).status,201);
  assert.equal((await post('hard-limit','extra')).status,429);
  assert.equal(checks,20);
});

test('不同来源独立，短时计数到期后恢复普通注册',async t=>{
  const {origin,application}=await setup(t,{...provider(async()=>validation()),trustProxy:1});
  const post=(name,source,token)=>fetch(origin+'/api/teachers/register',{
    method:'POST',
    headers:{'Content-Type':'application/json','X-Classroom-Request':'1','X-Forwarded-For':source},
    body:JSON.stringify({...registration(name),verificationToken:token}),
  });
  const campus='192.0.2.20', mobile='198.51.100.30';
  for(let n=0;n<5;n++)assert.equal((await post('campus-'+n,campus)).status,201);
  assert.equal((await post('campus-next',campus)).status,403);
  assert.equal((await post('mobile-first',mobile)).status,201);
  application.database.prepare("UPDATE login_failures SET locked_until=0 WHERE key GLOB 'registration-recent:*'").run();
  assert.equal((await post('campus-next',campus)).status,201);
});

test('Edge 只在触发后加载验证组件，失败可重试，完成后保留表单并注册', async t=>{
  const {client,origin}=await setup(t,provider(async()=>validation()));
  for(let n=0;n<5;n++)assert.equal((await client()('/teachers/register',registration('fixture-'+n))).status,201);
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:750},isMobile:true,hasTouch:true});
  await page.route(publicOrigin+'/**',async route=>{
    const url=new URL(route.request().url());
    const response=await route.fetch({url:origin+url.pathname+url.search});
    await route.fulfill({response});
  });
  let loads=0;
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*',route=>{
    loads++;
    if(loads===1)return route.abort();
    return route.fulfill({contentType:'application/javascript',body:
      "window.turnstile={render(el,options){const button=document.createElement('button');button.type='button';" +
      "button.textContent='通过本地模拟验证';button.onclick=()=>options.callback('browser-token');el.append(button);return 'widget';},remove(){},reset(){}};"
    });
  });
  await page.goto(publicOrigin+'/#register');
  await page.getByLabel('用户名',{exact:true}).fill('browser-verified');
  await page.getByLabel('密码',{exact:true}).fill(password);
  await page.getByLabel('确认密码',{exact:true}).fill(password);
  assert.equal(loads,0);
  await page.getByRole('button',{name:'注册账号'}).click();
  await page.getByRole('button',{name:'重试人机验证'}).click();
  await page.getByRole('button',{name:'通过本地模拟验证'}).click();
  await page.getByText('验证完成，可以提交注册。',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('用户名',{exact:true}).inputValue(),'browser-verified');
  await page.getByRole('button',{name:'注册账号'}).click();
  await page.getByText('注册成功，请登录',{exact:true}).waitFor();
  assert.equal(loads,2);
});
