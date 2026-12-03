import {build} from 'electron-builder';
import {readFile,access,mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {windowsPublisher} from './release-tools.js';
import {signingIdentity,assertSignedArtifact} from './signing-policy.js';
import address from '../student/platform-address.cjs';
const pkg=JSON.parse(await readFile('package.json','utf8'));
if(process.platform!=='win32')throw new Error('正式发布构建与Windows签名验证必须在Windows执行');
const identity=signingIdentity(process.env);
try{await access(resolve('.data/releases',pkg.version+'.json'));throw new Error('当前版本已发布。正式签名前先提升版本号并准备对应版本说明，禁止覆盖已发布安装包。');}catch(error){if(error.code!=='ENOENT')throw error;}
await access(resolve('docs/releases',pkg.version+'.md'));
const server = process.env.CLASSROOM_SERVER?.trim();
await build({win:['nsis'],x64:true,publish:'never',config:{...pkg.build,...(server?{extraMetadata:{classroomServer:address.platformOrigin(server)}}:{}),forceCodeSigning:true,win:{...pkg.build.win,signAndEditExecutable:true,signExecutable:true,signtoolOptions:{signingHashAlgorithms:['sha256'],rfc3161TimeStampServer:identity.timestampUrl,...(identity.certificateSha1?{certificateSha1:identity.certificateSha1}:{})}}}});
const file=resolve('student/release',`ClassroomStudent-Setup-${pkg.version}-x64.exe`);
const publisher=assertSignedArtifact(windowsPublisher(file),identity.expectedThumbprint,'安装包');
const application=assertSignedArtifact(windowsPublisher(resolve('student/release/win-unpacked/ClassroomStudent.exe')),identity.expectedThumbprint,'主程序');
await mkdir('.data/qa',{recursive:true});
await writeFile('.data/qa/code-signing-'+pkg.version+'.json',JSON.stringify({version:pkg.version,at:new Date().toISOString(),publisher,application},null,2));
console.log(JSON.stringify({version:pkg.version,publisherVerified:true,subject:publisher.subject,thumbprint:publisher.thumbprint,timestamped:true,applicationVerified:true}));
