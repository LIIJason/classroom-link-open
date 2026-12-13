import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('只有班主任能通过一体机扫码替换设备，替换后旧凭据失效',async t=>{
  const {teacher,pairDevice,origin,client}=await setup(t);
  const owner=await teacher('owner-enrollment');
  const first=await pairDevice(owner,{name:'测试班',deviceName:'原一体机'});
  const next=await pairDevice(owner,{classroomId:first.classroomId,deviceName:'新一体机',replace:true});
  assert.equal(next.classroomId,first.classroomId);
  const read=token=>fetch(origin+'/api/devices/me',{headers:{Authorization:'Bearer '+token}});
  assert.equal((await read(first.token)).status,401);
  assert.equal((await read(next.token)).status,200);
  const oldApply=await client()('/devices/apply',{classroomId:first.classroomId,name:'旧入口设备'});
  assert.equal(oldApply.status,404);
});
