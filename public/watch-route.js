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

// Hidden addresses, mDNS and ambiguous/mixed paths stay unknown.
export function directFamily(stats) {
  const entries = [...stats.values()];
  let pairs = entries.filter(s=>s.type==='transport' && s.dtlsState!=='closed').map(t=>stats.get(t.selectedCandidatePairId));
  if (!pairs.some(Boolean)) pairs = entries.filter(s=>s.type==='candidate-pair' && s.selected===true);
  const versions = new Set();
  for (const pair of pairs) {
    if (pair?.state !== 'succeeded') return;
    for (const id of [pair.localCandidateId,pair.remoteCandidateId]) {
      const address = stats.get(id)?.address;
      if (!address) continue;
      if (address.includes(':')) versions.add(6);
      else if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) versions.add(4);
    }
  }
  if (versions.size === 1) return [...versions][0];
}
