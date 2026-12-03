import {readFile,writeFile} from 'node:fs/promises';
const file=process.argv[2];if(!file)throw new Error('Provide a synthetic soak live JSON report');
const data=JSON.parse(await readFile(file,'utf8')),samples=data.samples??[];
const count=samples[0]?.count??0,duration=Number(process.argv[3]??1800);
const rows=[];
for(let index=0;index<count;index++){
  const values=samples.map(sample=>({elapsed:sample.elapsedSeconds,relay:sample.allRelay,...sample.rows.find(row=>row.index===index)}));
  const fps=values.map(row=>row.fps).filter(Number.isFinite),first=values[0],last=values.at(-1);
  const freezes=first&&last&&Number.isFinite(first.freezeCount)&&Number.isFinite(last.freezeCount)&&last.freezeCount>=first.freezeCount?last.freezeCount-first.freezeCount:null;
  const lost=first&&last?last.lost-first.lost:null,received=first&&last?last.received-first.received:null;
  const lossPercent=lost!==null&&received!==null&&lost>=0&&received>=0&&lost+received>0?100*lost/(lost+received):null;
  const averageFps=fps.length?fps.reduce((a,b)=>a+b,0)/fps.length:0,minimumFps=fps.length?Math.min(...fps):0;
  const coverage=values.length/Math.floor(duration/5),audioProgress=!!(first&&last&&last.audioPackets>first.audioPackets);
  const passed=coverage>=.98&&last?.elapsed>=duration-10&&values.every(row=>row.state==='connected'&&row.width===1280&&row.height===720&&row.relay)&&fps.length===values.length&&averageFps>=25&&minimumFps>=20&&freezes===0&&lossPercent!==null&&lossPercent<=1&&audioProgress;
  rows.push({index,averageFps,minimumFps,coverage,freezeAdded:freezes,lossPercent,audioProgress,passed});
}
const summary={source:file,scope:data.scope,durationTargetSeconds:duration,observedSeconds:samples.at(-1)?.elapsedSeconds??0,samples:samples.length,streams:count,passed:count>0&&rows.every(row=>row.passed),rows,limitation:'Same-computer source and receiver on one network. Not 50-stream distributed capacity or multi-week school acceptance.'};
await writeFile(file.replace('.json','-summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary));
process.exitCode=summary.passed?0:1;
