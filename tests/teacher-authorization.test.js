import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setup, createClassroomInvitation, joinClassroom } from './helpers.js';

test('老师只能访问班主任授予的班级，撤销该班授权后账号仍可登录',async t=>{
  const {teacher,pairDevice}=await setup(t);
  const owner=await teacher('auth-owner'), member=await teacher('auth-member'), other=await teacher('auth-other');
  const room=await pairDevice(owner,{name:'七年级一班'});
  const otherRoom=await pairDevice(other,{name:'七年级二班'});
  const access='/classroom-memberships/'+room.classroomId;
  const grant={userId:member.userId,decision:'approved'};
  assert.deepEqual((await member('/classrooms')).body.classrooms,[]);
  assert.equal((await joinClassroom(member,await createClassroomInvitation(owner,access))).status,200);
  assert.equal((await other(access+'/join-decision',grant)).status,404);
  assert.equal((await owner(access+'/join-decision',grant)).status,200);
  assert.deepEqual((await member('/classrooms')).body.classrooms.map(item=>item.id),[room.classroomId]);
  assert.equal((await member('/classrooms/'+otherRoom.classroomId+'/messages',{clientMessageId:randomUUID(),text:'测试'})).status,404);
  assert.equal((await owner(access+'/revoke-member',{userId:member.userId})).status,200);
  assert.deepEqual((await member('/classrooms')).body.classrooms,[]);
  assert.equal((await member('/me')).status,200);
});
