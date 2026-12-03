import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
const value=(name)=>process.argv.find(v=>v.startsWith(`--${name}=`))?.slice(name.length+3);
const file=value('session'),role=value('role'),shard=Number(value('shard'));
if(!file||!['sender','receiver'].includes(role)||!Number.isInteger(shard)||shard<0||shard>=10)throw new Error('Use --session=private-file --role=sender/receiver --shard=0..9');
const session=JSON.parse(await readFile(file,'utf8')),room=session.shards[shard];if(!room||Date.now()>session.expiresAt)throw new Error('Session unavailable');
const browser=await chromium.launch({...(process.platform==='win32'?{channel:'msedge'}:{}),headless:true});
const path=`.data/qa/distributed-node-${shard}-${role}-${Date.now()}.json`;await mkdir('.data/qa',{recursive:true});
const report={role,shard,placementLabel:value('label')??'unspecified',samples:[]};
try{
  const page=await browser.newPage();await page.goto(session.origin+room[role+'Url']);await page.locator('#join').click();
  await page.waitForFunction(()=>window.capacityLabState?.joined);
  const deadline=Math.min(session.expiresAt,Date.now()+50*60000);
  console.log(`NODE_READY ${shard} ${role}; REPORT ${path}`);
  let lastAt=0;
  while(Date.now()<deadline){
    const state=await page.evaluate(()=>window.capacityLabState);
    if(state.error)throw new Error('Node connection interrupted');
    if(state.latest&&state.latest.at!==lastAt){lastAt=state.latest.at;report.samples.push(state.latest);await writeFile(path,JSON.stringify(report));}
    if(state.finished)break;
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
}catch(error){report.failure=error.name;process.exitCode=1;console.error('CAPACITY_NODE_FAILED '+error.name);}
finally{await browser.close();await writeFile(path,JSON.stringify(report,null,2));}
