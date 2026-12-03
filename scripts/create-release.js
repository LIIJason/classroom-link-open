import {readFile,writeFile,mkdir,copyFile,rename,stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash,createPublicKey,sign} from 'node:crypto';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import {windowsPublisher} from './release-tools.js';
import {assertSignedArtifact} from './signing-policy.js';
const {verifyRelease,compareVersions}=createRequire(import.meta.url)('../student/release-trust.cjs');
const pkg=JSON.parse(await readFile('package.json','utf8'));
const version=process.argv[2]??pkg.version;
if(!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version))throw new Error('Invalid version');
const filename=`ClassroomStudent-Setup-${version}-x64.exe`,file=resolve('student/release',filename),directory=resolve('.data/releases');
const bytes=(await stat(file)).size;
const digest=createHash('sha256');for await(const chunk of createReadStream(file))digest.update(chunk);
const publisher=windowsPublisher(file);
if(process.env.REQUIRE_CODE_SIGNING==='1'||publisher.verified){
  const expectedThumbprint=process.env.CLASSROOM_PUBLISHER_THUMBPRINT||process.env.CLASSROOM_CERT_THUMBPRINT;
  if(!expectedThumbprint||!/^[a-fA-F0-9]{40}$/.test(expectedThumbprint))throw new Error('正式发布必须指定预期发布者证书指纹CLASSROOM_PUBLISHER_THUMBPRINT');
  assertSignedArtifact(publisher,expectedThumbprint,'安装包');
  assertSignedArtifact(windowsPublisher(resolve('student/release/win-unpacked/ClassroomStudent.exe')),expectedThumbprint,'主程序');
}
const notes=await readFile(`docs/releases/${version}.md`,'utf8');
const key=await readFile('.data/release-signing/private.pem','utf8');
const expected=JSON.parse(await readFile('public/release-key.json','utf8')).publicKey;
if(createPublicKey(key).export({type:'spki',format:'der'}).toString('base64')!==expected)throw new Error('发布私钥与内置信任公钥不匹配');
const pilotFromVersion=process.env.CLASSROOM_PILOT_FROM_VERSION;
const payload=JSON.stringify({version,filename,bytes,sha256:digest.digest('hex'),platform:'win32',arch:'x64',publishedAt:Date.now(),publisher,notes,pilotFromVersion,...(compareVersions(version,'0.4.4')>=0?{installationAgreementVersion:1}:{})});
const envelope={payload,signature:sign(null,Buffer.from(payload),key).toString('base64')};verifyRelease(envelope);
await mkdir(directory,{recursive:true});
try {await stat(join(directory,version+'.json'));throw new Error('版本已发布，禁止覆盖；请增加版本号');}catch(error){if(error.code!=='ENOENT')throw error;}
await copyFile(file,join(directory,filename+'.pending'));await rename(join(directory,filename+'.pending'),join(directory,filename));
await writeFile(join(directory,version+'.json.pending'),JSON.stringify(envelope));await rename(join(directory,version+'.json.pending'),join(directory,version+'.json'));
console.log(JSON.stringify({version,bytes,publisherVerified:publisher.verified,sha256:JSON.parse(payload).sha256,directory}));
