import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {summarizeDistributed} from './capacity-summary.js';
const argument=(name,fallback)=>process.argv.find(v=>v.startsWith(`--${name}=`))?.split('=')[1]??fallback;
const shards=Number(argument('shards',10)),countPerShard=Number(argument('per-shard',5)),duration=Number(argument('seconds',300));
if(!Number.isInteger(shards)||shards<1||shards>10||!Number.isInteger(countPerShard)||countPerShard<1||countPerShard>25||shards*countPerShard>100||!Number.isInteger(duration)||duration<30||duration>1800)throw new Error('Invalid bounded capacity configuration');
const environment=parseEnv(await readFile('.data/deploy/server.env','utf8')),origin=`https://${environment.DOMAIN}`;
let cookie,group;
async function api(path,body){const response=await fetch(origin+path,{method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json','X-Classroom-Request':'1',...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});const incoming=response.headers.get('set-cookie');if(incoming)cookie=incoming.split(';')[0];const result=await response.json();if(!response.ok)throw new Error(`API ${response.status}`);return result;}
await api('/api/login',{username:environment.ADMIN_USERNAME,password:environment.ADMIN_PASSWORD});
const root='.data/qa';await mkdir(root,{recursive:true});
const sessionFile=`${root}/distributed-session-${Date.now()}.json`,reportFile=sessionFile.replace('session','report');
const report={startedAt:Date.now(),configuration:{shards,countPerShard,duration},snapshots:[],scope:'Distributed synthetic sources and receivers. Nodes must be placed on independent machines/networks; never classifies co-located nodes as independent.'};
try{
  group=await api('/capacity-lab/api/groups',{shards,countPerShard,duration});
  await writeFile(sessionFile,JSON.stringify({origin,...group},null,2),{mode:0o600});
  console.log(`PRIVATE_SESSION_FILE ${sessionFile}`);console.log(`REPORT ${reportFile}`);console.log(`Use capacity-node.js with this private session file, --shard=0..${shards-1} and --role=sender/receiver. Ticket URLs are not printed.`);
  const readyDeadline=Date.now()+15*60000;
  let started=false,begun=false,finishAt;
  while(true){
    const state=await api(`/capacity-lab/api/groups/${group.id}/status`);report.snapshots.push(state);
    if(state.shards.some(shard=>!shard.present||shard.stopped))throw new Error('A node stopped or room disappeared');
    if(!started&&state.shards.every(shard=>shard.joined.sender&&shard.joined.receiver)) {await api(`/capacity-lab/api/groups/${group.id}/start`,{transport:argument('transport','udp')});started=true;console.log('ALL_NODES_JOINED');}
    if(started&&!begun&&state.shards.every(shard=>shard.phase&&['sender','receiver'].every(side=>shard.reports[side]?.rows?.length===countPerShard&&shard.reports[side].rows.every(row=>row.state==='connected')))){
      const result=await api(`/capacity-lab/api/groups/${group.id}/begin`,{});finishAt=result.startedAt+duration*1000;begun=true;console.log('SYNCHRONIZED_MEASUREMENT_STARTED');
    }
    await writeFile(reportFile,JSON.stringify(report));
    if(begun&&Date.now()>finishAt+6000)break;
    if(!begun&&Date.now()>readyDeadline)throw new Error('Nodes did not become ready in 15 minutes');
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  report.verdict=summarizeDistributed(report.snapshots,report.configuration);console.log(JSON.stringify({finished:true,passed:report.verdict.passed,reportFile}));
}catch(error){report.failure=error.message;process.exitCode=1;console.error('DISTRIBUTED_TEST_FAILED '+error.message);}
finally{
  if(group){await api(`/capacity-lab/api/groups/${group.id}/stop`,{}).catch(()=>{});await new Promise(resolve=>setTimeout(resolve,2500));await api(`/capacity-lab/api/groups/${group.id}/release`,{}).catch(()=>{});}
  await writeFile(reportFile,JSON.stringify(report,null,2));
}
