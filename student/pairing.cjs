const {randomBytes} = require('node:crypto');
const QRCode = require('qrcode');
const protocol = require('./protocol.cjs');
const {platformOrigin} = require('./platform-address.cjs');

function pairingRecovery(settings) {
  const pending=!!settings.pairing && !settings.encryptedToken;
  // Older builds could save a proof before any address was configured.
  // Otherwise a missing flag means confirmation may already have succeeded.
  return {pending,canDiscard:pending && (settings.pairingConfirmPending===false ||
    (!settings.serverUrl && settings.pairingConfirmPending===undefined))};
}

function createPairing({getSettings,saveSettings,safeStorage,request,onBound}) {
  let chain=Promise.resolve();
  let image;
  const newSecret=()=>randomBytes(32).toString('base64url');
  async function operation(action,payload) {
    const settings=getSettings();
    if (settings.encryptedToken) return {status:'idle'};
    if (!settings.pairing && action!=='start') return {status:'idle'};
    if (action==='discard') {
      if (!pairingRecovery(settings).canDiscard) throw new Error('请先联网核实绑定结果');
      const next={...settings};
      delete next.pairing;
      delete next.pairingConfirmPending;
      saveSettings(next);
      image=undefined;
      return {status:'idle'};
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据保护不可用，暂时无法保存设备绑定');
    const decode=value=>JSON.parse(safeStorage.decryptString(Buffer.from(value,'base64')));
    let keys=settings.pairing ? decode(settings.pairing) : null;
    if (action==='start' && !keys) {
      if (!settings.serverUrl) throw new Error('请先设置平台地址');
      platformOrigin(settings.serverUrl);
      keys={proof:newSecret(),code:newSecret(),name:payload.name};
    }
    // A lost confirmation response can mean the server already bound this device.
    if (action==='confirm') saveSettings({...settings,pairingConfirmPending:true});
    let result;
    try {
      result=await request('/device-pairings/'+action, action==='start' ? {...keys,protocol} :
        {proof:keys.proof,...(action==='confirm' && {teacherId:payload.teacherId})});
    } catch (error) {
      if (action!=='confirm' || error.status!==409) throw error;
      saveSettings({...settings,pairingConfirmPending:false});
      return {status:'rejected',message:error.message};
    }
    if (result.protocol!==protocol) throw new Error('请使用教室连接首版服务端');
    if (getSettings().serverUrl!==settings.serverUrl) throw new Error('平台地址已更改，请重新生成二维码');
    if (result.status==='bound' || result.status==='expired') {
      const next={...getSettings()};
      delete next.pairing;
      delete next.pairingConfirmPending;
      image=undefined;
      if (result.status==='bound') {
        next.encryptedToken=safeStorage.encryptString(keys.proof).toString('base64');
      }
      saveSettings(next);
      if (result.status==='bound') await onBound();
      return result;
    }
    if (!['waiting','review'].includes(result.status)) throw new Error('无法核实绑定结果');
    if (!settings.pairing || settings.pairingConfirmPending!==false || action==='confirm') {
      const next={...settings,pairing:settings.pairing ?? safeStorage.encryptString(JSON.stringify(keys)).toString('base64')};
      next.pairingConfirmPending=false;
      saveSettings(next);
    }
    const url=settings.serverUrl+'/#pair/'+keys.code;
    if (image?.url!==url) image={url,qr:await QRCode.toDataURL(url,{width:250,margin:3})};
    return {...result,...image};
  }
  return (action,payload={})=>{
    const next=chain.then(()=>operation(action,payload));
    chain=next.catch(()=>{});
    return next;
  };
}

module.exports={createPairing,pairingRecovery};
