import { createMediaSharing } from './media.js';

const bridge = window.student;
createMediaSharing(bridge);
async function reportMediaInventory(){
  try {
    const devices=await navigator.mediaDevices.enumerateDevices();
    await bridge.command('diagnostics',{cameraCount:Math.min(32,devices.filter(d=>d.kind==='videoinput').length),microphoneCount:Math.min(32,devices.filter(d=>d.kind==='audioinput').length)});
  } catch { /* Inventory is optional and never requests capture permissions. */ }
}
reportMediaInventory();
navigator.mediaDevices.addEventListener('devicechange',reportMediaInventory);
