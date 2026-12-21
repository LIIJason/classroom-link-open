import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkDeployment } from '../server/check-deployment.js';

const base = {
  PUBLIC_ORIGIN: 'https://school.test', ADMIN_USERNAME: 'demo',
  ADMIN_PASSWORD: 'synthetic-password', TURN_SECRET: 'a'.repeat(32),
  TURN_URLS: 'turn:192.0.2.1:3478?transport=udp,turn:[2001:db8::1]:3478?transport=tcp',
};

test('部署预检允许关闭人机验证，提醒临时容量测试，允许独立配置验证组件', () => {
  const result = checkDeployment({ ...base, CAPACITY_LAB_ENABLED: '1' });
  assert.deepEqual(result.errors, []);
  assert.equal(result.warnings.length, 2);
  const enabled = { ...base, REGISTRATION_VERIFICATION: 'turnstile',
    TURNSTILE_SITE_KEY: 'demo-public', TURNSTILE_SECRET_KEY: 'demo-secret' };
  assert.deepEqual(checkDeployment(enabled), { errors: [], warnings: [] });
  for (const patch of [{ TURNSTILE_REGION: 'other' }, { TURNSTILE_SECRET_KEY: '' },
    { TURNSTILE_SITE_KEY: 'demo-secret' }]) {
    assert.ok(checkDeployment({ ...enabled, ...patch }).errors.length);
  }
});

test('预检拒绝示例配置、错误来源、中继、密钥复用及失配的注册选项', () => {
  for (const patch of [
    { PUBLIC_ORIGIN: 'https://classroom.example.com' }, { PUBLIC_ORIGIN: 'http://school.test' },
    { PUBLIC_ORIGIN: 'https://user@school.test' }, { PUBLIC_ORIGIN: 'https://school.test/path' },
    { ADMIN_PASSWORD: 'replace-with-a-long-random-password' }, { ADMIN_USERNAME: '' },
    { TURN_SECRET: 'short' }, { ADMIN_PASSWORD: base.TURN_SECRET },
    { TURN_URLS: 'turn:replace-with-server-public-ip:3478' }, { TURN_URLS: 'turn:host:99999' },
    { EMAIL_REGISTRATION: '1' }, { REGISTRATION_VERIFICATION: 'typo' },
  ]) assert.ok(checkDeployment({ ...base, ...patch }).errors.length, Object.keys(patch)[0]);
});

test('命令返回可用于部署的退出码，不回显敏感值', () => {
  for (const status of [0, 1]) {
    const env = { ...base, ...(status ? { ADMIN_PASSWORD: base.TURN_SECRET } : {}) };
    const result = spawnSync(process.execPath, ['server/check-deployment.js'], { env, encoding: 'utf8' });
    assert.equal(result.status, status);
    for (const value of Object.values(env)) assert.ok(!(result.stdout + result.stderr).includes(value));
  }
});
