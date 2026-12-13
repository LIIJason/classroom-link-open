import { hashToken, HttpError } from './auth.js';
import { transaction } from './database.js';
import { failureGuard } from './security.js';

const domains = {
  global: 'https://challenges.cloudflare.com',
  china: 'https://challenges.cloudflare-cn.com',
};
const action = 'teacher_registration';
const riskWindow = 120_000;
const tokenLifetime = 300_000;

export function registrationVerification(db, publicOrigin, config) {
  if (!config) return null;
  const { siteKey, secretKey, region = 'global', request = fetch } = config;
  const origin = Object.hasOwn(domains, region) && domains[region];
  const hostname = publicOrigin && new URL(publicOrigin).hostname;
  if (!origin || !siteKey?.trim() || !secretKey?.trim() || !hostname) {
    throw new Error('启用注册人机验证需要有效的 Turnstile 区域、站点密钥、服务端密钥和 PUBLIC_ORIGIN');
  }
  const read = db.prepare('SELECT failures, locked_until FROM login_failures WHERE key=?');
  const countRecent = db.prepare(
    'INSERT INTO login_failures VALUES (?,1,?,?) ON CONFLICT(key) DO UPDATE SET ' +
    'failures=CASE WHEN locked_until>? THEN failures+1 ELSE 1 END, updated_at=excluded.updated_at, ' +
    'locked_until=CASE WHEN locked_until>? THEN locked_until ELSE excluded.locked_until END',
  );
  const reserve = db.prepare('INSERT OR IGNORE INTO login_failures VALUES (?,1,?,?)');
  const requireVerification = () => new HttpError(403, '请完成人机验证后再注册', 'registration-verification-required');

  function shouldVerify(rateKey, recentKey, token) {
    const now = Date.now();
    // Check the existing quota before showing a challenge or contacting Turnstile.
    if (read.get(rateKey)?.locked_until > now) failureGuard(db, [rateKey]);
    const recent = read.get(recentKey);
    if (token !== undefined || (recent?.locked_until > now && recent.failures >= 5)) return true;
    failureGuard(db, [rateKey]);
    countRecent.run(recentKey, now, now + riskWindow, now, now);
    return false;
  }

  async function protect(ip, token) {
    const source = hashToken(ip);
    const rateKey = 'ip:teacher-registration:' + source;
    const recentKey = 'registration-recent:' + source;
    if (!transaction(db, () => shouldVerify(rateKey, recentKey, token))) return;
    if (typeof token !== 'string' || !token.trim() || token.length > 2048) throw requireVerification();
    const now = Date.now();
    if (!reserve.run('registration-token:' + hashToken(token), now, now + tokenLifetime).changes) {
      throw requireVerification();
    }
    let result;
    try {
      const response = await request(origin + '/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret: secretKey, response: token }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('Turnstile unavailable');
      result = await response.json();
    } catch {
      throw new HttpError(503, '人机验证暂不可用，请稍后重试');
    }
    const issued = typeof result?.challenge_ts === 'string' ? Date.parse(result.challenge_ts) : NaN;
    const checkedAt = Date.now();
    if (result?.success !== true || result.hostname !== hostname || result.action !== action ||
        !Number.isFinite(issued) || issued < checkedAt - tokenLifetime || issued > checkedAt + 30_000) {
      throw requireVerification();
    }
    // Charge successful verification retries only once, without unlocking the shared IP.
    transaction(db, () => {
      const time = Date.now();
      failureGuard(db, [rateKey]);
      countRecent.run(recentKey, time, time + riskWindow, time, time);
    });
  }

  return { origin, protect, widget: { siteKey, origin, action } };
}
