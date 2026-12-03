export function summarizeDistributed(snapshots,{duration,countPerShard,shards}){
  const results=[];
  for(let shard=0;shard<shards;shard++)for(const side of ['sender','receiver']){
    const unique=new Map();let startedAt;
    for(const snapshot of snapshots){const entry=snapshot.shards[shard];if(entry?.phase?.startedAt)startedAt=entry.phase.startedAt;const report=entry?.reports?.[side];if(report&&startedAt&&report.at>=startedAt+5000)unique.set(report.at,report);}
    const samples=[...unique.values()].sort((a,b)=>a.at-b.at),expected=Math.max(1,Math.floor((duration-5)/2)-1);
    const streams=[];
    for(let index=0;index<countPerShard;index++){
      const rows=samples.map(sample=>({at:sample.at,hidden:sample.hidden,...sample.rows?.find(row=>row.index===index)}));
      const fps=rows.map(row=>row.fps).filter(Number.isFinite),first=rows[0],last=rows.at(-1);
      const mean=fps.length?fps.reduce((a,b)=>a+b,0)/fps.length:0,min=fps.length?Math.min(...fps):0;
      let lost=null,freezeAdded=null,audioProgress=false;
      if(first&&last){
        if(Number.isFinite(first.freezeCount)&&Number.isFinite(last.freezeCount)&&last.freezeCount>=first.freezeCount)freezeAdded=last.freezeCount-first.freezeCount;
        const packets=last.packetsReceived-first.packetsReceived,drops=last.packetsLost-first.packetsLost;
        if(Number.isFinite(packets)&&Number.isFinite(drops)&&packets>=0&&drops>=0&&packets+drops>0)lost=100*drops/(packets+drops);
        audioProgress=last.audioPackets>first.audioPackets;
      }
      const coverage=samples.length/expected;
      const valid=rows.length>0&&rows.every(row=>!row.hidden&&row.state==='connected'&&row.width===1280&&row.height===720&&row.route==='relay');
      const passed=coverage>=.9&&fps.length===rows.length&&valid&&mean>=25&&min>=20&&audioProgress&&(side==='sender'||freezeAdded===0&&lost!==null&&lost<=1);
      streams.push({index,meanFps:mean,minimumFps:min,samples:rows.length,coverage,freezeAdded,lossPercent:lost,audioProgress,passed});
    }
    results.push({shard,side,streams,passed:streams.every(row=>row.passed)});
  }
  return {passed:results.length===shards*2&&results.every(result=>result.passed),scope:'Synthetic media only; source/receiver placement and network must be documented separately.',results};
}
