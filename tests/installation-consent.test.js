import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const { consumeInstallationConsent } = createRequire(import.meta.url)('../student/installation-consent.cjs');

test('仅消费新安装确认的授权，一次消费且保留平台地址', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'classroom-consent-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial = { encryptedToken: null, serverUrl: 'https://example.test' };
  assert.deepEqual(consumeInstallationConsent(directory, initial, () => assert.fail('不应写入')), initial);
  writeFileSync(join(directory, 'installation-media-consent.ini'), 'version=1\r\nmicrophone=1\r\ncamera=1\r\n');
  let saved;
  const result = consumeInstallationConsent(directory, initial, (value) => { saved = value; });
  assert.equal(result.allowCamera, true);
  assert.equal(result.allowMicrophone, true);
  assert.equal(result.encryptedToken, initial.encryptedToken);
  assert.equal(result.serverUrl, initial.serverUrl);
  assert.deepEqual(saved, result);
  assert.equal(existsSync(join(directory, 'installation-media-consent.ini')), false);
  const revoked = { ...result, allowCamera: false };
  assert.deepEqual(consumeInstallationConsent(directory, revoked, () => assert.fail('不应重复授权')), revoked);
});

test('未勾选、无授权文件和无效文件均不意外开放权限，持久化失败可重试', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'classroom-consent-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'installation-media-consent.ini');
  writeFileSync(file, 'version=1\nmicrophone=0\ncamera=1\n');
  const result = consumeInstallationConsent(directory, {}, () => {});
  assert.equal(result.allowMicrophone, false);
  assert.equal(result.allowCamera, true);
  assert.equal(result.installationConsentPending, true);
  writeFileSync(file, '{"camera":true}');
  assert.deepEqual(consumeInstallationConsent(directory, {}, () => assert.fail('无效授权不能保存')), {});
  writeFileSync(file, 'version=1\nmicrophone=1\ncamera=1\n');
  assert.throws(() => consumeInstallationConsent(directory, {}, () => { throw new Error('disk full'); }), /disk full/);
  assert.equal(existsSync(file), true);
});

test('新版安装同意记录保存版本与时间，拒绝不同意或缺少媒体授权，静默升级不重复开启',t=>{
  const directory=mkdtempSync(join(tmpdir(),'classroom-agreement-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const file=join(directory,'installation-media-consent.ini'),initial={encryptedToken:null,serverUrl:'https://example.test'};
  for(const invalid of ['version=2\nagreement=0\nmicrophone=1\ncamera=1\n','version=2\nagreement=1\nmicrophone=0\ncamera=1\n']){
    writeFileSync(file,invalid);assert.deepEqual(consumeInstallationConsent(directory,initial,()=>assert.fail('不同意不能保存授权')),initial);
  }
  writeFileSync(file,'version=2\r\nagreement=1\r\nmicrophone=1\r\ncamera=1\r\n');
  const accepted=consumeInstallationConsent(directory,initial,()=>{});assert.equal(accepted.installationAgreementVersion,1);assert.ok(accepted.installationAgreementAcceptedAt>0);assert.equal(accepted.allowCamera,true);assert.equal(accepted.allowMicrophone,true);assert.equal(accepted.encryptedToken,initial.encryptedToken);
  const revoked={...accepted,allowCamera:false,allowMicrophone:false};assert.deepEqual(consumeInstallationConsent(directory,revoked,()=>assert.fail('升级不能重新授权')),revoked);
  for (const existing of [
    { ...revoked, encryptedToken: 'test-binding', allowMicrophone: true },
    { encryptedToken: 'test-binding', allowMicrophone: false, allowCamera: true },
    { encryptedToken: null, allowCamera: false },
  ]) {
    writeFileSync(file,'version=2\r\nagreement=1\r\nmicrophone=1\r\ncamera=1\r\n');
    assert.deepEqual(consumeInstallationConsent(directory,existing,()=>assert.fail('手动覆盖安装也不能重开权限')),existing);
    assert.equal(existsSync(file),false);
  }
});

test('正常卸载后的新安装清除旧绑定，保留平台地址，写入失败后可重试', t => {
  const directory = mkdtempSync(join(tmpdir(), 'classroom-reinstall-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'installation-media-consent.ini');
  writeFileSync(file, 'version=3\r\nagreement=1\r\nmicrophone=1\r\ncamera=1\r\n');
  const old = {
    encryptedToken: 'old-test-binding',
    pairing: 'old-test-pairing',
    serverUrl: 'https://example.test',
    installationAgreementVersion: 1,
    allowMicrophone: false,
    allowCamera: false,
  };
  assert.throws(() => consumeInstallationConsent(directory, old, () => { throw new Error('disk full'); }), /disk full/);
  assert.equal(existsSync(file), true);
  const result = consumeInstallationConsent(directory, old, (value, options) => {
    assert.equal(options.resetBinding, true);
    assert.equal(value.encryptedToken, null);
    assert.equal(value.serverUrl, old.serverUrl);
  });
  assert.equal(result.encryptedToken, null);
  assert.equal(result.pairing, undefined);
  assert.equal(result.installationConsentPending, true);
  assert.equal(existsSync(file), false);
});
