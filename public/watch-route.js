export const routeNames={direct:'直连',relay:'中继',connecting:'连接中',unknown:'尚未上报'};

// An offered or merely nominated candidate is not evidence of the active path.
export function selectedRoute(stats) {
  const entries=[...stats.values()];
  const transports=entries.filter(s=>s.type==='transport' && s.dtlsState!=='closed');
  let pairs=transports.map(t=>stats.get(t.selectedCandidatePairId));
  if (!pairs.some(Boolean)) pairs=entries.filter(s=>s.type==='candidate-pair'&&s.selected===true);
  if (!pairs.length) return 'unknown';
  let complete=true;
  for (const pair of pairs) {
    if (!pair || pair.state!=='succeeded') { complete=false; continue; }
    const types=[stats.get(pair.localCandidateId)?.candidateType,stats.get(pair.remoteCandidateId)?.candidateType];
    if (types.includes('relay')) return 'relay';
    if (!types.every(t=>['host','srflx','prflx'].includes(t))) complete=false;
  }
  return complete?'direct':'unknown';
}
