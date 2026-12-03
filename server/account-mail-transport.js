import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function accountMailTransport(configPath) {
  if (!configPath) return undefined;
  const helper = fileURLToPath(new URL('../deploy/account-mail.py', import.meta.url));
  let sending = 0;
  return (recipient, subject, body) => new Promise((resolve, reject) => {
    if (sending >= 4) {
      reject(new Error('Account mail relay is busy'));
      return;
    }
    sending++;
    const worker = execFile('python3', [helper, configPath], {timeout:20000, maxBuffer:16384}, error => {
      sending--;
      if (error) reject(new Error('Account mail relay failed'));
      else resolve();
    });
    worker.stdin.on('error', () => {});
    worker.stdin.end(JSON.stringify({recipient,subject,body}));
  });
}
