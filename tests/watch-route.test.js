import test from 'node:test';
import assert from 'node:assert/strict';
import {selectedRoute} from '../public/watch-route.js';

test('仅按成功且实际选中的线路判定，任意一端中继都算中继，缺少证据不推断直连',()=>{
  const stats=new Map([
    ['t',{type:'transport',selectedCandidatePairId:'p'}],
    ['p',{type:'candidate-pair',state:'succeeded',localCandidateId:'a',remoteCandidateId:'b'}],
    ['other',{type:'candidate-pair',state:'succeeded',nominated:true,remoteCandidateId:'r'}],
    ['a',{candidateType:'srflx'}], ['b',{candidateType:'host'}], ['r',{candidateType:'relay'}]
  ]);
  assert.equal(selectedRoute(stats),'direct');
  stats.get('a').candidateType='relay';
  assert.equal(selectedRoute(stats),'relay');
  stats.get('a').candidateType='prflx';
  stats.get('b').candidateType='relay';
  assert.equal(selectedRoute(stats),'relay');
  stats.delete('b');
  assert.equal(selectedRoute(stats),'unknown');
  stats.delete('t');
  assert.equal(selectedRoute(stats),'unknown');
  stats.get('other').selected=true;
  assert.equal(selectedRoute(stats),'relay');
  stats.get('other').state='failed';
  assert.equal(selectedRoute(stats),'unknown');
});
