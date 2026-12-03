// Run only by a verified server operator inside the app container.
import { existsSync } from 'node:fs';
import { openDatabase } from '../server/database.js';
import { findLoginAccount, loginIdentifier } from '../server/auth.js';
import { accountMailTransport } from '../server/account-mail-transport.js';
import { createAccountEmail } from '../server/account-email.js';
import { recordAudit } from '../server/platform.js';

const databasePath=process.env.DATABASE_PATH??'.data/classroom.sqlite';
const [identifier,reason]=process.argv.slice(2);
const origin=process.env.PUBLIC_ORIGIN;
if(!identifier || !reason || reason.length<10 || reason.length>500 || !existsSync(databasePath))throw new Error('请指定现有平台管理员账号及 10–500 字的身份核实依据');
if(!origin?.startsWith('https://'))throw new Error('需要实际 HTTPS 平台地址');
const db=openDatabase(databasePath);
try {
  const account=findLoginAccount(db,loginIdentifier(identifier));
  if(!account || account.role!=='platform_admin' || !account.active)throw new Error('平台管理员不存在');
  const mail=createAccountEmail(db,{send:accountMailTransport(process.env.ACCOUNT_MAIL_CONFIG),publicOrigin:origin});
  if(await mail.requestReset(account.id)) {
    recordAudit(db,{id:'server-operator',username:'server-operator'},null,'platform-password-reset-mail',{reason});
    console.log('密码重置链接已发送到已验证邮箱。');
  }else console.log('近期已发送密码重置邮件。');
}finally{db.close();}
