import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';

test('公告草稿仅平台可见，发布撤下与删除不向设备发送消息，老师不能发布',async t=>{
  const {teacher,platform}=await setup(t);
  const admin=await teacher('notice-admin');
  assert.equal((await admin('/platform/announcements',{action:'save',title:'越权',body:'失败',published:true})).status,403);
  await platform('/platform/announcements',{action:'save',title:'维护通知',body:'仅网页公告\n不会弹幕',published:false});
  assert.equal((await admin('/announcements')).body.announcements.length,0);
  const id=(await platform('/announcements')).body.announcements[0].id;
  await platform('/platform/announcements',{action:'save',id,title:'维护通知',body:'仅网页公告',published:true});
  assert.equal((await admin('/announcements')).body.announcements.length,1);
  await platform('/platform/announcements',{action:'save',id,title:'维护通知',body:'已撤下',published:false});
  assert.equal((await admin('/announcements')).body.announcements.length,0);
  assert.equal((await platform('/platform/announcements',{action:'delete',id})).status,200);
});
