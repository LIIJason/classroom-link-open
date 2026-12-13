import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { setup } from './helpers.js';

const privateGuideDirectory = fileURLToPath(new URL('../server/platform-guide/', import.meta.url));
const hasPrivateGuide = existsSync(new URL('../server/platform-guide/index.html', import.meta.url));

test('平台管理指南和每张配图都需要平台管理员权限', async t => {
  const { origin, teacher, platform } = await setup(t, {platformGuideDirectory:privateGuideDirectory});
  const account = await teacher('guide-reader');
  const guide = '/api/platform/guide';
  const images = ['guide-teacher-accounts.png', 'guide-platform-rollout.png'];
  const request = (path, cookie, method = 'GET') => fetch(origin + path, {
    method,
    headers: cookie ? { Cookie: cookie } : {},
  });
  const resources = [
    [guide, /text\/html/, /封禁老师账号与班级接管/],
    ...images.map(name => [guide + '/assets/' + name, /image\/png/]),
  ];

  for (const [path, contentType, content] of resources) {
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, account.cookie)).status, 403);
    assert.equal((await request(path, undefined, 'HEAD')).status, 401);
    assert.equal((await request(path, account.cookie, 'HEAD')).status, 403);
    const allowed = await request(path, platform.cookie);
    assert.equal(allowed.headers.get('cache-control'), 'no-store');
    if (!hasPrivateGuide) {
      assert.equal(allowed.status, 404);
      assert.deepEqual(await allowed.json(),{message:'尚未部署平台管理指南或配图'});
      continue;
    }
    assert.equal(allowed.status, 200);
    assert.match(allowed.headers.get('content-type'), contentType);
    if (content) assert.match(await allowed.text(), content);
    else assert.equal(Buffer.from(await allowed.arrayBuffer()).subarray(0,8).toString('hex'), '89504e470d0a1a0a');
  }
  for (const name of images) {
    assert.equal((await request('/guide-assets/' + name, platform.cookie)).status, 404);
    assert.equal((await request('/server/platform-guide/' + name)).status, 404);
  }
  const oldSession = platform.cookie;
  assert.equal((await platform('/logout', {})).status, 200);
  assert.equal((await request(guide, oldSession)).status, 401);
});

test('公开源码部署没有私有指南时为平台管理员返回说明', async t => {
  const { platform } = await setup(t, {
    platformGuideDirectory:fileURLToPath(new URL('../server/', import.meta.url)),
  });
  assert.deepEqual(await platform('/platform/guide'), {
    status:404, body:{message:'尚未部署平台管理指南或配图'},
  });
});

test('服务器保护页面可分别设置总观看和中继观看上限',async t=>{
  const {origin,platform}=await setup(t);
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1360,height:900}});
  await context.addCookies([{name:'classroom_session',value:platform.cookie.split('=')[1],url:origin}]);
  const page=await context.newPage();
  await page.goto(origin+'/#protection');
  const total=page.getByLabel('总观看上限（路）',{exact:true});
  const relay=page.getByLabel('中继观看上限（路）',{exact:true});
  const relayUnlimited=page.getByRole('checkbox',{name:'中继观看上限不限',exact:true});
  const totalUnlimited=page.getByRole('checkbox',{name:'总观看上限不限',exact:true});
  const save=page.getByRole('button',{name:'保存观看上限',exact:true});
  await total.waitFor();
  assert.equal(await total.inputValue(),'100');
  assert.equal(await relay.isDisabled(),true);
  await total.fill('20');
  await relayUnlimited.uncheck();
  await relay.fill('5');
  await save.click();
  await page.getByText(/总上限 20 路；当前中继 0 路 \/ 中继上限 5 路/).waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await relay.waitFor();
  assert.equal(await relay.inputValue(),'5');
  await totalUnlimited.check();
  await relay.fill('0');
  await save.click();
  await page.getByText(/总上限 不限；当前中继 0 路 \/ 中继上限 0 路/).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
});

test('设备诊断在手机和电脑按班主任用户名或完整邮箱识别设备', async t => {
  const { application, origin, teacher, pairDevice, platform } = await setup(t);
  const named = await teacher('named-owner');
  const emailOnly = await teacher('generated-email-account');
  const namedEmail = 'named-owner-verified@example.test';
  const signInEmail = 'another-owner-verified@example.test';
  const verifyEmail = application.database.prepare('INSERT INTO administrator_emails VALUES (?,?,?)');
  verifyEmail.run(named.userId,namedEmail,Date.now());
  verifyEmail.run(emailOnly.userId,signInEmail,Date.now());
  application.database.prepare('INSERT INTO email_registered_users VALUES (?)').run(emailOnly.userId);
  await pairDevice(named,{name:'七年级一班',deviceName:'教学一体机'});
  await pairDevice(emailOnly,{name:'八年级一班',deviceName:'教学一体机'});

  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([{ name:'classroom_session', value:platform.cookie.split('=')[1], url:origin }]);
  const page = await context.newPage();
  await page.goto(origin+'/#diagnostics');
  const search = page.getByRole('searchbox',{name:'搜索设备'});
  const first = page.getByRole('button',{name:/七年级一班.*教学一体机.*班主任：named-owner/});
  const second = page.getByRole('button',{name:/八年级一班.*教学一体机.*班主任：another-owner-verified@example.test/});
  await first.waitFor();
  await second.waitFor();
  await search.fill('NAMED-OWNER');
  await second.waitFor({state:'hidden'});
  assert.equal(await first.count(),1);
  await search.fill(namedEmail);
  await first.waitFor();
  assert.equal(await second.count(),0);

  await page.setViewportSize({width:390,height:844});
  await search.fill(signInEmail);
  await second.click();
  const detail = page.getByRole('dialog');
  await detail.getByText('班主任：'+signInEmail,{exact:false}).waitFor();
  assert.equal(await first.count(),0);
  assert.equal(await page.getByText('generated-email-account',{exact:false}).count(),0);
  assert.equal(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
});

test('浏览器验证平台运维与班主任分离，在手机布局打开班级', async (t) => {
  const { teacher, pairDevice, origin } = await setup(t, {platformGuideDirectory:privateGuideDirectory});
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: '登录教室连接' }).waitFor();
  assert.equal(await page.getByRole('link',{name:'申请开通学校'}).count(),0);
  await page.getByRole('link',{name:'使用指南',exact:true}).click();
  await page.getByRole('link',{name:/我是老师/}).waitFor();
  await page.getByRole('link',{name:/我是班主任/}).waitFor();
  assert.equal(await page.locator('#platform-updates').count(),0);
  assert.equal(await page.locator('a[href*="/api/platform/guide"], img[src*="/api/platform/guide"]').count(),0);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({width:1440,height:1000});
  await page.goBack();
  await page.getByLabel('邮箱或用户名',{exact:true}).fill('platform');
  await page.getByLabel('密码',{exact:true}).fill('platform-test-password');
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('heading',{name:'操作记录'}).waitFor();
  assert.equal(await page.getByRole('link',{name:/学校申请|学校管理/}).count(),0);
  await page.getByRole('link',{name:'平台管理指南',exact:true}).click();
  await page.getByRole('heading',{name:'平台管理指南',exact:true}).waitFor();
  if (hasPrivateGuide) {
    await page.getByRole('heading',{name:'封禁老师账号与班级接管',exact:true}).waitFor();
    const accountImage = page.getByRole('img',{name:/搜索并确认封禁/});
    await accountImage.scrollIntoViewIfNeeded();
    await accountImage.evaluate(img => img.decode());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({width:390,height:844});
    await page.locator('[aria-label="指南目录"]').getByRole('link',{name:'版本发布',exact:true}).click();
    await page.getByRole('heading',{name:'平台管理员怎么推送学生端更新',exact:true}).waitFor();
    const releaseImage = page.getByRole('img',{name:/发布设置显示推送开关/});
    await releaseImage.scrollIntoViewIfNeeded();
    await releaseImage.evaluate(img => img.decode());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } else {
    await page.getByText('当前部署尚未配置平台管理指南。',{exact:true}).waitFor();
  }
  await page.setViewportSize({width:1440,height:1000});
  await page.getByRole('navigation',{name:'平台管理'}).getByRole('link',{name:'设备诊断',exact:true}).click();
  await page.getByRole('heading',{name:'设备诊断'}).waitFor();
  await page.getByText('暂无匹配设备').waitFor();
  await page.getByRole('button',{name:'退出登录'}).click();
  await page.getByRole('heading',{name:'登录教室连接'}).waitFor();
  const owner=await teacher('browser-owner');
  await pairDevice(owner,{name:'七年级一班'});
  await page.getByLabel('邮箱或用户名',{exact:true}).fill('browser-owner');
  await page.getByLabel('密码',{exact:true}).fill('teacher-test-password');
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('heading',{name:'七年级一班',exact:true}).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  const sessionPage = await page.evaluate(() => performance.timeOrigin);
  await page.locator('#menu').click();
  await page.getByRole('link', { name: '使用指南', exact: true }).click();
  await page.getByRole('heading', { name: '老师怎么用', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), sessionPage);
  await page.goBack();
  await page.getByRole('link', { name: '进入班级：七年级一班',exact:true }).click();
  await page.getByText('学生端离线', { exact: true }).first().waitFor();
  await page.getByLabel('通知内容').fill('请翻到第 12 页');
  await page.getByRole('button', { name: '发送弹幕', exact: true }).click();
  await page.getByText('学生端离线，发送失败，请在线后重新发送', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => { location.hash = 'guide/owner'; });
  await page.getByRole('heading', { name: '班主任怎么管理班级', exact: true }).waitFor();
  await page.getByRole('heading', { name: '解除一体机绑定', exact: true }).waitFor();
  await page.getByRole('heading', { name: '删除或恢复班级', exact: true }).waitFor();
  await page.getByText('学生端更新由平台管理员安排。',{exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:'平台管理指南',exact:true}).count(),0);
  assert.equal(await page.locator('#platform-updates').count(),0);
  await page.evaluate(() => { location.hash = 'guide/platform-updates'; });
  await page.getByRole('heading', { name: '老师怎么用', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), sessionPage);
  assert.deepEqual(errors, []);
});
