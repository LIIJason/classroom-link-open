import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {signingIdentity,assertSignedArtifact} from '../scripts/signing-policy.js';
import {windowsPublisher} from '../scripts/release-tools.js';
const thumb='A'.repeat(40),other='B'.repeat(40);

test('正式签名拒绝缺失、歧义或不匹配身份，并固定SHA256签名的证书选择指纹',()=>{
  assert.throws(()=>signingIdentity({}),/缺少真实签名凭据/);
  assert.throws(()=>signingIdentity({CSC_LINK:'private.pfx'}),/40位/);
  assert.throws(()=>signingIdentity({CSC_LINK:'private.pfx',CLASSROOM_CERT_THUMBPRINT:thumb}),/只能选择一种/);
  assert.throws(()=>signingIdentity({CLASSROOM_CERT_THUMBPRINT:thumb,CLASSROOM_PUBLISHER_THUMBPRINT:other}),/不一致/);
  assert.throws(()=>signingIdentity({CLASSROOM_CERT_THUMBPRINT:thumb,CLASSROOM_TIMESTAMP_URL:'file:///local'}),/无效/);
  assert.equal(signingIdentity({CLASSROOM_CERT_THUMBPRINT:thumb.toLowerCase()}).expectedThumbprint,thumb);
  assert.equal(signingIdentity({CSC_LINK:'private.pfx',CLASSROOM_PUBLISHER_THUMBPRINT:thumb}).certificateSha1,undefined);
});

test('正式发布拒绝未知发布者、证书指纹不符、非代码签名用途及缺少时间戳',()=>{
  const signed={verified:true,status:'Valid',thumbprint:thumb,timestamped:true,codeSigning:true};
  assert.equal(assertSignedArtifact(signed,thumb,'主程序'),signed);
  for(const patch of [{verified:false},{status:'HashMismatch'},{thumbprint:other},{timestamped:false},{codeSigning:false}])assert.throws(()=>assertSignedArtifact({...signed,...patch},thumb,'安装包'));
});

test('缺少证书时真实构建命令失败；已发布版本在构建前拒绝覆盖',{skip:process.platform!=='win32'},async()=>{
  const run=promisify(execFile),env={...process.env};
  for(const name of ['CSC_LINK','WIN_CSC_LINK','CLASSROOM_CERT_THUMBPRINT','CLASSROOM_PUBLISHER_THUMBPRINT'])delete env[name];
  await assert.rejects(run(process.execPath,['scripts/build-signed.js'],{env,windowsHide:true}),error=>error.code===1&&error.stderr.includes('缺少真实签名凭据'));
  // Published local release exists on the build workstation; this branch never starts signing.
  const {existsSync}=await import('node:fs');const pkg=JSON.parse(await (await import('node:fs/promises')).readFile('package.json','utf8'));
  if(existsSync('.data/releases/'+pkg.version+'.json'))await assert.rejects(run(process.execPath,['scripts/build-signed.js'],{env:{...env,CLASSROOM_CERT_THUMBPRINT:thumb},windowsHide:true}),error=>error.code===1&&error.stderr.includes('当前版本已发布'));
});

test('Windows原生签名检查不会把未签名脚本当作正式发布者',{skip:process.platform!=='win32'},()=>{
  const result=windowsPublisher('student/update-runner.ps1');
  assert.equal(result.verified,false);assert.equal(result.timestamped,false);assert.equal(result.codeSigning,false);
});
