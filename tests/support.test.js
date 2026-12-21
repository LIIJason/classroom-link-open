import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import { chromium } from 'playwright';
import { setup } from './helpers.js';

test('登录首页和独立支持页提供项目反馈入口', async t => {
  const { origin } = await setup(t);
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  await page.goto(origin);
  await page.getByRole('heading',{name:'支持与交流',exact:true}).waitFor();
  await page.getByRole('link',{name:'项目支持说明'}).click();
  assert.equal(new URL(page.url()).pathname, '/support.html');
  await page.getByText(/GitHub 仓库中打开 Issues/).waitFor();
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
  await page.goto(origin+'/downloads.html');
  await page.getByRole('link',{name:'学生端安装说明',exact:true}).click();
  await page.getByRole('heading',{name:'教室连接使用指南',exact:true}).waitFor();
  await page.getByRole('link',{name:/我是老师/}).click();
  assert.equal(new URL(page.url()).hash,'#teacher');
  await page.goto(origin+'/downloads.html');
  await page.getByRole('link',{name:'支持与交流'}).click();
  await page.getByRole('heading',{name:'支持与交流',exact:true}).waitFor();
  await page.getByText(/GitHub 仓库中打开 Issues/).waitFor();
});

test('后台的支持与交流沿用工作区布局，在同一网页内切换', async t => {
  const { origin, platform, teacher } = await setup(t);
  const schoolAdmin = await teacher('support-admin');
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined });
  t.after(() => browser.close());
  const cases = [{ account: platform, landing: '操作记录', width: 1366, height: 768 },
    { account: schoolAdmin, landing: '我的班级', width: 390, height: 844 }];
  for (const { account, landing, width, height } of cases) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.context().addCookies([{name:'classroom_session',value:account.cookie.split('=')[1],url:origin}]);
    await page.goto(origin);
    await page.getByRole('heading',{name:landing,exact:true}).waitFor();
    const startingTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    const menu = page.getByRole('button',{name:'菜单 ☰'});
    if (await menu.isVisible()) await menu.click();
    const supportLink = page.getByRole('link',{name:'支持与交流',exact:true});
    await supportLink.click();
    await page.getByRole('heading',{name:'支持与交流',exact:true}).waitFor();
    assert.equal(new URL(page.url()).hash,'#support');
    assert.equal(await page.locator('.sidebar a[href="#support"]').getAttribute('aria-current'),'page');
    await page.getByRole('heading',{name:'项目反馈',exact:true}).waitFor();
    await page.getByText(/GitHub 仓库中打开 Issues/).waitFor();
    await page.getByText('发出前请遮住学生姓名、画面和账号信息。',{exact:true}).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    assert.equal(await page.evaluate(() => performance.timeOrigin),startingTimeOrigin);
    await page.getByRole('link',{name:'查看图解使用指南'}).click();
    assert.equal(new URL(page.url()).hash,'#guide');
    if (account === platform) {
      const bundled=existsSync(new URL('../server/platform-guide/index.html',import.meta.url));
      const missing=page.getByText('当前部署尚未配置平台管理指南。');
      await (bundled ? page.locator('.guide-chapters #accounts h2') : missing).waitFor();
      await page.locator('.guide-roles a[href="#guide/diagnostics"]').click();
      await (bundled ? page.locator('.guide-chapters #diagnostics h2') : missing).waitFor();
    } else {
      await page.getByRole('heading',{name:'老师怎么用',exact:true}).waitFor();
      await page.getByRole('link',{name:'常见问题',exact:true}).click();
      await page.getByRole('heading',{name:'常见问题',exact:true}).waitFor();
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    assert.equal(await page.evaluate(() => performance.timeOrigin),startingTimeOrigin);
    await page.goBack();
    await page.goBack();
    await page.getByRole('heading',{name:'支持与交流',exact:true}).waitFor();
    await page.goBack();
    await page.getByRole('heading',{name:landing,exact:true}).waitFor();
    assert.equal(await page.evaluate(() => performance.timeOrigin),startingTimeOrigin);
    await page.close();
  }
});
