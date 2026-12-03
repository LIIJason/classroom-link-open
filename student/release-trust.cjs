const {createPublicKey,verify}=require('node:crypto');
const trust=require('../public/release-key.json');
function validVersion(value){return typeof value==='string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);}
function compareVersions(a,b){if(!validVersion(a)||!validVersion(b))throw new Error('Invalid version');const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;}
function verifyRelease(envelope,publicKey=trust.publicKey) {
  if(!envelope || typeof envelope.payload!=='string' || envelope.payload.length>20000 || typeof envelope.signature!=='string')throw new Error('Invalid release signature');
  if(!verify(null,Buffer.from(envelope.payload,'utf8'),createPublicKey({key:Buffer.from(publicKey,'base64'),type:'spki',format:'der'}),Buffer.from(envelope.signature,'base64')))throw new Error('Invalid release signature');
  const release=JSON.parse(envelope.payload);
  if(!validVersion(release.version)||release.platform!=='win32'||release.arch!=='x64'||release.filename!==`ClassroomStudent-Setup-${release.version}-x64.exe`||!Number.isSafeInteger(release.bytes)||release.bytes<1024||release.bytes>256*1024**2||!/^[a-f0-9]{64}$/.test(release.sha256)||typeof release.notes!=='string'||release.notes.length>4000||!Number.isFinite(release.publishedAt))throw new Error('Invalid release metadata');
  if(!release.publisher || typeof release.publisher.verified!=='boolean' || (release.publisher.verified && (typeof release.publisher.thumbprint!=='string'||!/^[a-fA-F0-9]{40,64}$/.test(release.publisher.thumbprint))))throw new Error('Invalid release publisher');
  if(release.installationAgreementVersion!==undefined&&release.installationAgreementVersion!==1)throw new Error('Invalid installation agreement');
  if(release.pilotFromVersion!==undefined&&(!validVersion(release.pilotFromVersion)||compareVersions(release.pilotFromVersion,release.version)>=0))throw new Error('Invalid pilot version');
  return release;
}
function manifestAutoUpdates(version){return validVersion(version)&&compareVersions(version,'0.4.2')>=0;}
function automaticRelease(release){return release.publisher.verified||manifestAutoUpdates(release.version);}
function acceptsAgreementRelease(release,clientVersion){return !release.installationAgreementVersion||(validVersion(clientVersion)&&compareVersions(clientVersion,'0.4.4')>=0);}
module.exports={verifyRelease,compareVersions,validVersion,manifestAutoUpdates,automaticRelease,acceptsAgreementRelease};
