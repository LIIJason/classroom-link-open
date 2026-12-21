const { existsSync, readFileSync, unlinkSync } = require('node:fs');
const path = require('node:path');

// 仅消费安装向导明确确认的选择；普通升级和静默安装不改变原权限。
function consumeInstallationConsent(directory, settings, persist) {
  const file = path.join(directory, 'installation-media-consent.ini');
  if (!existsSync(file)) return settings;
  const content = readFileSync(file, 'utf8');
  const version = /^version=([23])\r?\nagreement=1\r?\nmicrophone=1\r?\ncamera=1\r?\n?$/.exec(content)?.[1];
  const agreement = version !== undefined;
  const freshInstall = version === '3';
  const match = agreement ? [null,'1','1'] : /^version=1\r?\nmicrophone=([01])\r?\ncamera=([01])\r?\n?$/.exec(content);
  if (!match) { unlinkSync(file); return settings; }
  if (!freshInstall && (settings.encryptedToken || settings.installationAgreementVersion ||
      Object.hasOwn(settings, 'allowMicrophone') || Object.hasOwn(settings, 'allowCamera'))) {
    unlinkSync(file);
    return settings;
  }
  const updated = { ...settings, allowMicrophone: match[1] === '1', allowCamera: match[2] === '1', installationConsentPending: true };
  if (freshInstall) {
    updated.encryptedToken = null;
    delete updated.pairing;
    delete updated.pairingConfirmPending;
  }
  if(agreement){updated.installationAgreementVersion=1;updated.installationAgreementAcceptedAt=Date.now();}
  persist(updated, { resetBinding: freshInstall });
  unlinkSync(file);
  return updated;
}
module.exports = { consumeInstallationConsent };
