const bridge = window.student;
const container = document.querySelector('#bulletins');
const chime = document.querySelector('#bulletin-chime');
const queue = [];
const lanes = [false, false, false];

function visibility() { bridge.overlayVisible(lanes.some(Boolean)); }
async function playBulletinChime(element) {
  if (!element.isConnected || chime.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
  if (await bridge.requestBulletinChime() && element.isConnected) {
    chime.currentTime = 0;
    await chime.play();
    bridge.bulletinChimeStarted();
  }
}
function display() {
  for (let lane = 0; lane < lanes.length && queue.length; lane++) {
    if (lanes[lane]) continue;
    lanes[lane] = true;
    const element = document.createElement('div');
    element.className = `bulletin lane-${lane}`;
    const {text, playChime} = queue.shift();
    element.textContent = text;
    container.append(element);
    const width = element.getBoundingClientRect().width;
    const animation = element.animate([{ transform: `translateX(${innerWidth}px)` }, { transform: `translateX(${-width}px)` }], { duration: (innerWidth + width) / 150 * 1000, easing: 'linear', fill: 'forwards' });
    if (playChime) requestAnimationFrame(() => {
      playBulletinChime(element).catch(() => { /* 弹幕已经显示，播放失败时不重试。 */ });
    });
    animation.onfinish = () => { element.remove(); lanes[lane] = false; display(); visibility(); };
  }
  visibility();
}
bridge.onBulletin((bulletin) => { queue.push(bulletin); display(); });
bridge.onClearBulletins(() => {
  queue.length = 0;
  chime.pause();
  for (const animation of container.getAnimations({subtree:true})) {
    animation.onfinish = null;
    animation.cancel();
  }
  container.replaceChildren();
  lanes.fill(false);
  visibility();
});

let voicePlayer;
let voiceUrl;
function stopVoice() {
  voicePlayer?.pause();
  voicePlayer = null;
  if (voiceUrl) URL.revokeObjectURL(voiceUrl);
  voiceUrl = null;
}
bridge.onStopVoice(stopVoice);
bridge.onVoice(async (message) => {
  stopVoice();
  let player;
  try {
    const bytes = Uint8Array.from(atob(message.audioBase64), (character) => character.charCodeAt(0));
    voiceUrl = URL.createObjectURL(new Blob([bytes], { type: message.mime }));
    player = new Audio(voiceUrl);
    voicePlayer = player;
    let finished = false;
    function finish(successful) {
      if (finished || voicePlayer !== player) return;
      finished = true;
      stopVoice();
      bridge.voiceComplete(message.id, successful);
    }
    player.onended = () => finish(true);
    player.onerror = () => finish(false);
    await player.play();
  } catch {
    if (player && voicePlayer !== player) return;
    stopVoice();
    bridge.voiceComplete(message.id, false);
  }
});
