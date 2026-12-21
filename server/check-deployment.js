// Inspect only the app's resolved environment. Never open a database or print values.
export function checkDeployment(env) {
  const errors = [];
  const warnings = [];
  const value = key => env[key]?.trim() ?? '';
  const placeholder = key => !value(key) || /^replace-with-/i.test(value(key));
  const origin = value('PUBLIC_ORIGIN');
  const url = URL.parse(origin);
  if (!url || url.protocol !== 'https:' || url.origin !== origin ||
      url.hostname === 'classroom.example.com' || origin !== env.PUBLIC_ORIGIN) {
    errors.push('PUBLIC_ORIGIN 需为实际 HTTPS 来源，不含路径、凭据或末尾斜杠。');
  }
  if (placeholder('ADMIN_USERNAME')) errors.push('请设置 ADMIN_USERNAME。');
  for (const [key, min] of [['ADMIN_PASSWORD', 16], ['TURN_SECRET', 32]]) {
    if (placeholder(key) || value(key).length < min) errors.push(`${key} 请使用至少 ${min} 位独立随机值。`);
  }
  if (value('TURN_SECRET') && value('TURN_SECRET') === value('ADMIN_PASSWORD')) {
    errors.push('管理密码和 TURN 密钥不能共用。');
  }
  if (value('TURN_URLS').split(',').some(item => {
    const match = /^turns?:([^\s/?@#\\]+)(?:\?transport=(?:udp|tcp))?$/.exec(item.trim());
    const relay = match && URL.parse('https://' + match[1]);
    return !relay || relay.port === '0' || /replace-with-/i.test(relay.hostname);
  })) {
    errors.push('请检查 TURN_URLS 的中继地址。');
  }
  if (env.CAPACITY_LAB_ENABLED === '1') warnings.push('容量测试入口已开启，正式使用前建议关闭。');
  const mode = env.REGISTRATION_VERIFICATION ?? 'off';
  if (mode === 'off') {
    warnings.push('注册人机验证已关闭，仍保留硬限流。请在目标网络验证后按需启用。');
  } else if (mode === 'turnstile') {
    if (placeholder('TURNSTILE_SITE_KEY') || placeholder('TURNSTILE_SECRET_KEY') ||
        value('TURNSTILE_SITE_KEY') === value('TURNSTILE_SECRET_KEY') ||
        !['global', 'china'].includes(env.TURNSTILE_REGION || 'global')) {
      errors.push('请检查 Turnstile 区域和两项独立密钥。');
    }
  } else {
    errors.push('REGISTRATION_VERIFICATION 仅支持 off 或 turnstile。');
  }
  if (env.EMAIL_REGISTRATION === '1' && !value('ACCOUNT_MAIL_CONFIG')) {
    errors.push('启用邮箱注册需要配置 ACCOUNT_MAIL_CONFIG。');
  }
  return { errors, warnings };
}

if (import.meta.main) {
  const { errors, warnings } = checkDeployment(process.env);
  for (const message of warnings) console.warn('提醒', message);
  for (const message of errors) console.error('错误', message);
  if (errors.length) process.exitCode = 1;
  else console.log('部署配置静态检查通过。');
}
