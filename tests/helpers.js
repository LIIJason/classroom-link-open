import protocol from '../student/protocol.cjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createApplication } from '../server/app.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function seedMediaConsent(profile, {microphone=true,camera=true}={}) {
  await mkdir(profile,{recursive:true});
  await writeFile(join(profile,'settings.json'),JSON.stringify({
    installationAgreementVersion:1, allowMicrophone:microphone, allowCamera:camera,
  }),{flag:'wx'});
}

export async function bindStudent(control,owner,name,expectedReviewer) {
  await control.getByRole('button',{name:'生成绑定二维码'}).click();
  await control.waitForFunction(()=>document.querySelector('#pairing-qr').naturalWidth>0);
  const {url}=await control.evaluate(()=>window.student.command('pairing-status'));
  const code=new URL(url).hash.slice('#pair/'.length);
  assert.equal((await owner('/device-pairings/scan',{code,name})).status,200);
  if (expectedReviewer) {
    await control.getByText(expectedReviewer+'申请绑定「'+name+'」。请现场核对。',{exact:true}).waitFor();
  }
  await control.getByRole('button',{name:'确认绑定'}).click();
  await control.getByRole('button',{name:'验证班主任身份'}).waitFor();
  const device=(await control.evaluate(()=>window.student.command('state'))).device;
  assert.equal(device.classroomName,name);
  return device;
}

export async function createClassroomInvitation(owner, membershipPath) {
  const result=await owner(membershipPath+'/invitation',{});
  assert.equal(result.status,200);
  return result.body.code;
}

export function joinClassroom(applicant,code) {
  return applicant('/classroom-invitations/join',{code});
}

export async function setup(t, options = {}) {
  const application = await createApplication({ databasePath: ':memory:', adminUsername: 'platform', adminPassword: 'platform-test-password', ...options });
  await new Promise((resolve) => application.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    // Edge may leave a speculative socket open without sending an HTTP request.
    const closing = application.close();
    application.server.closeAllConnections();
    await closing;
  });
  const origin = `http://127.0.0.1:${application.server.address().port}`;
  function client() {
    let cookie;
    const request = async (path, body, method) => {
      const response = await fetch(`${origin}/api${path}`, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      request.cookie = cookie;
      return { status: response.status, body: await response.json() };
    };
    return request;
  }
  const platform = client();
  assert.equal((await platform('/login', { username: 'platform', password: 'platform-test-password' })).status, 200);
  async function teacher(username) {
    const account=client(), credentials={username,password:'teacher-test-password'};
    const registered=await account('/teachers/register',{...credentials,confirmPassword:credentials.password});
    assert.equal(registered.status,201);
    account.userId=registered.body.userId;
    assert.equal((await account('/login',credentials)).status,200);
    return account;
  }
  async function pairDevice(owner,{name,classroomId,deviceName='测试一体机',replace=false}={}) {
    const endpoint=client(), secret=()=>randomBytes(32).toString('base64url');
    const proof=secret(),code=secret(),path='/device-pairings/';
    assert.equal((await endpoint(path+'start',{protocol,proof,code,name:deviceName})).status,200);
    assert.equal((await owner(path+'scan',{code,name,classroomId,replace})).status,200);
    const confirmation=await endpoint(path+'confirm',{proof,teacherId:owner.userId});
    assert.equal(confirmation.status,200);
    const binding=await fetch(origin+'/api/devices/me',{headers:{Authorization:'Bearer '+proof}});
    assert.equal(binding.status,200);
    return {...(await binding.json()).device,token:proof};
  }
  return { application, client, platform, teacher, pairDevice, origin };
}
