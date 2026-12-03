const bridge = window.student;
const container = document.querySelector('#bulletins');
const queue = [];
const lanes = [false, false, false];

function visibility() { bridge.overlayVisible(lanes.some(Boolean)); }
function display() {
  for (let lane = 0; lane < lanes.length && queue.length; lane++) {
    if (lanes[lane]) continue;
    lanes[lane] = true;
    const element = document.createElement('div');
    element.className = `bulletin lane-${lane}`;
    element.textContent = queue.shift();
    container.append(element);
    const width = element.getBoundingClientRect().width;
    const animation = element.animate([{ transform: `translateX(${innerWidth}px)` }, { transform: `translateX(${-width}px)` }], { duration: (innerWidth + width) / 150 * 1000, easing: 'linear', fill: 'forwards' });
    animation.onfinish = () => { element.remove(); lanes[lane] = false; display(); visibility(); };
  }
  visibility();
}
bridge.onBulletin((text) => { queue.push(text); display(); });
