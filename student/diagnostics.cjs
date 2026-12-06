const os=require('node:os');
const { createNetworkDiagnostics } = require('./network-diagnostics.cjs');
function createDiagnostics(version,permissions) {
  let previous,media={cameraCount:null,microphoneCount:null,lastError:'none'},update={updateStatus:'idle',updateError:'none'};
  const network = createNetworkDiagnostics();
  return {
    refreshNetwork(){return network.refresh();},
    media(value){media={...media,...value};},
    error(code){media.lastError=code;},
    update(value){update={...update,...value};},
    snapshot(){
      const cpus=os.cpus(),now=cpus.reduce((a,c)=>({idle:a.idle+c.times.idle,total:a.total+Object.values(c.times).reduce((x,y)=>x+y,0)}),{idle:0,total:0});
      const cpuPercent=previous&&now.total>previous.total?Math.max(0,Math.min(100,100*(1-(now.idle-previous.idle)/(now.total-previous.total)))):null;
      previous=now;
      const windows=os.release().split('.').map(Number);
      return {version,os:process.platform==='win32'?(windows[2]>=22000?'Windows 11':windows[0]===10?'Windows 10':'Windows'):process.platform==='linux'?'Linux':process.platform==='darwin'?'macOS':'unknown',arch:['x64','ia32','arm64'].includes(process.arch)?process.arch:'unknown',microphoneAllowed:permissions().microphone,cameraAllowed:permissions().camera,cpuPercent,memoryFreeMB:Math.round(os.freemem()/1024**2),uptimeSeconds:Math.floor(process.uptime()),...media,...update,network:network.snapshot()};
    },
  };
}
module.exports={createDiagnostics};
