const {randomBytes} = require('node:crypto');
const QRCode = require('qrcode');
const protocol = require('./protocol.cjs');

function createPairing({getSettings,saveSettings,safeStorage,request,onBound}) {
  let chain=Promise.resolve();
  let image;
  const newSecret=()=>randomBytes(32).toString('base64url');
  async function operation(action,payload) {
    const settings=getSettings();
    if (settings.encryptedToken) return {status:'idle'};
    if (!settings.pairing && action!=='start') return {status:'idle'};
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据保护不可用，暂时无法保存设备绑定');
    const decode=value=>JSON.parse(safeStorage.decryptString(Buffer.from(value,'base64')));
    let keys=settings.pairing ? decode(settings.pairing) : null;
    if (action==='start' && !keys) {
      keys={proof:newSecret(),code:newSecret(),name:payload.name};
      saveSettings({...settings,pairing:safeStorage.encryptString(JSON.stringify(keys)).toString('base64')});
    }
    const result=await request('/device-pairings/'+action, action==='start' ? {...keys,protocol} :
      {proof:keys.proof,...(action==='confirm' && {teacherId:payload.teacherId})});
    if (result.protocol!==protocol) throw new Error('请使用教室连接首版服务端');
    if (result.status==='bound' || result.status==='expired') {
      const next={...getSettings()};
      delete next.pairing;
      image=undefined;
      if (result.status==='bound') {
        next.encryptedToken=safeStorage.encryptString(keys.proof).toString('base64');
        if (!next.installationConsentPending) next.allowMicrophone=next.allowCamera=false;
      }
      saveSettings(next);
      if (result.status==='bound') await onBound();
      return result;
    }
    const url=getSettings().serverUrl+'/#pair/'+keys.code;
    if (image?.url!==url) image={url,qr:await QRCode.toDataURL(url,{width:250,margin:3})};
    return {...result,...image};
  }
  return (action,payload={})=>{
    const next=chain.then(()=>operation(action,payload));
    chain=next.catch(()=>{});
    return next;
  };
}

module.exports={createPairing};
