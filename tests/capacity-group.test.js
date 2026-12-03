import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setup} from './helpers.js';
import {summarizeDistributed} from '../scripts/capacity-summary.js';

test('分布式组仅平台创建、角色票据隔离、所有分片就绪后统一计时，释放后失效',async t=>{
  const {platform,school,origin}=await setup(t,{capacityLabEnabled:true,turnSecret:'group-test-secret',turnUrls:['turn:127.0.0.1:3478?transport=udp']});
  const admin=await school('group-school','组测试学校');
  async function call(path,body,cookie=platform.cookie,extra={}){const response=await fetch(origin+'/capacity-lab/api/'+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Classroom-Request':'1',...(cookie?{Cookie:cookie}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)});return {status:response.status,body:await response.json()};}
  assert.equal((await call('groups',{shards:2,countPerShard:1,duration:30},admin.cookie)).status,403);
  assert.equal((await call('groups',{shards:10,countPerShard:25,duration:30})).status,400);
  const created=await call('groups',{shards:2,countPerShard:1,duration:30});assert.equal(created.status,201);
  const group=created.body,seats=[];
  assert.equal((await call(`groups/${group.id}/start`,{transport:'udp'})).status,409);
  for(const room of group.shards)for(const role of ['sender','receiver']){
    const ticket=new URLSearchParams(room[role+'Url'].split('#')[1]).get('ticket'),headers={'X-Capacity-Ticket':ticket,'X-Capacity-Client':randomUUID()};
    assert.equal((await call(`rooms/${room.id}/join`,{},null,headers)).status,200);seats.push({room,role,headers});
  }
  assert.equal((await call(`groups/${group.id}/start`,{transport:'udp'})).status,200);
  assert.equal((await call(`groups/${group.id}/begin`,{})).status,409);
  const status=(await call(`groups/${group.id}/status`)).body;
  for(const seat of seats){const phase=status.shards.find(r=>r.id===seat.room.id).phase;
    await call(`rooms/${seat.room.id}/report`,{phaseId:phase.id,rows:[{index:0,state:'connected'}]},null,seat.headers);
  }
  const begun=await call(`groups/${group.id}/begin`,{});assert.equal(begun.status,200);
  const measuring=(await call(`groups/${group.id}/status`)).body;assert.ok(measuring.shards.every(s=>s.phase.startedAt===begun.body.startedAt));
  assert.equal((await call(`groups/${group.id}/status`,undefined,admin.cookie)).status,403);
  await call(`groups/${group.id}/release`,{});
  assert.equal((await call(`rooms/${seats[0].room.id}/events`,undefined,null,seats[0].headers)).status,401);
});

test('容量判定不以平均帧率掩盖冻结、低帧或缺样',()=>{
  const startedAt=100000,snapshots=[];
  for(let n=3;n<=30;n++){
    const at=startedAt+n*2000;
    const row={index:0,state:'connected',width:1280,height:720,route:'relay',fps:30,audioPackets:n*100,packetsReceived:n*200,packetsLost:0,freezeCount:0};
    snapshots.push({shards:[{phase:{startedAt},reports:{sender:{at,hidden:false,rows:[{...row}]},receiver:{at,hidden:false,rows:[{...row}]}}}]});
  }
  const config={duration:60,countPerShard:1,shards:1};assert.equal(summarizeDistributed(snapshots,config).passed,true);
  snapshots.at(-1).shards[0].reports.receiver.rows[0].freezeCount=1;assert.equal(summarizeDistributed(snapshots,config).passed,false);
  snapshots.at(-1).shards[0].reports.receiver.rows[0].freezeCount=0;snapshots.at(-1).shards[0].reports.receiver.rows[0].fps=12;assert.equal(summarizeDistributed(snapshots,config).passed,false);
  assert.equal(summarizeDistributed(snapshots.slice(-4),config).passed,false);
});
