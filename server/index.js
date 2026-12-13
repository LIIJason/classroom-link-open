import { createApplication } from './app.js';
import { accountMailTransport } from './account-mail-transport.js';

const port = Number(process.env.PORT ?? 3000);
const origin = process.env.PUBLIC_ORIGIN;
if (process.env.NODE_ENV === 'production' && !origin?.startsWith('https://')) {
  throw new Error('生产部署需要设置 HTTPS PUBLIC_ORIGIN');
}
const application = await createApplication({
  databasePath: process.env.DATABASE_PATH,
  adminUsername: process.env.ADMIN_USERNAME,
  adminPassword: process.env.ADMIN_PASSWORD,
  publicOrigin: origin,
  sendAccountMail: accountMailTransport(process.env.ACCOUNT_MAIL_CONFIG),
  emailRegistration: process.env.EMAIL_REGISTRATION === '1',
  registrationVerification: process.env.REGISTRATION_VERIFICATION === 'turnstile' ? {
    region: process.env.TURNSTILE_REGION || 'global',
    siteKey: process.env.TURNSTILE_SITE_KEY,
    secretKey: process.env.TURNSTILE_SECRET_KEY,
  } : undefined,
  secureCookies: origin?.startsWith('https://'),
  stunUrl: process.env.STUN_URL,
  turnUrls: process.env.TURN_URLS?.split(',').map((url) => url.trim()).filter(Boolean),
  turnSecret: process.env.TURN_SECRET,
  trustProxy: process.env.TRUST_PROXY === '1' ? 1 : false,
  capacityLabEnabled: process.env.CAPACITY_LAB_ENABLED === '1',
  releaseDirectory:process.env.RELEASE_DIRECTORY,
  loadGuard: process.env.LOAD_GUARD_DIRECTORY ? { directory: process.env.LOAD_GUARD_DIRECTORY, networkInterface: process.env.LOAD_GUARD_INTERFACE ?? 'eth0' } : undefined,
});
application.server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`教室平台已启动，端口 ${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => application.close().then(() => process.exit(0)));
