const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const easing = 'cubic-bezier(.2,.8,.2,1)';
let previousIndex;
let previousSection;

// Hash navigation rebuilds the shell. Keep only the previous tab and history position.
export function replaceWorkspace(root, html) {
  const oldTab = root.querySelector('.dashboard-tabs [aria-current=page]')?.hash;
  const index = window.navigation?.currentEntry?.index;
  const section = location.hash.slice(1).split('/')[0];
  const backwards = index < previousIndex || (previousSection && !section);
  const refreshing = index != null && index === previousIndex && section === previousSection;
  previousIndex = index;
  previousSection = section;
  root.innerHTML = html;
  if (refreshing || reduced()) return;
  const pane = root.querySelector('.workspace-body,.auth-card');
  const tabs = pane.querySelector('.dashboard-tabs');
  const from = oldTab && tabs && [...tabs.children].find(link => link.hash === oldTab);
  const to = tabs?.querySelector('[aria-current=page]');
  if (from && to && from !== to) {
    const offset = from.offsetLeft - to.offsetLeft;
    if (from.offsetTop === to.offsetTop && to.offsetWidth) {
      const marker = document.createElement('span');
      marker.className = 'tab-marker';
      to.append(marker);
      marker.animate([
        {transform:'translateX('+offset+'px) scaleX('+from.offsetWidth/to.offsetWidth+')'},
        {transform:'none'},
      ], {duration:220,easing});
    }
    const content = pane.querySelector('.dashboard-tabs ~ :is(.dashboard-split,.panel,form):not([hidden])');
    if (content) enter(content, offset > 0);
  } else if (pane.matches('.workspace-body')) {
    // Move the padded content, never the full viewport or the fixed phone dock.
    for (const part of pane.querySelectorAll(':scope > :not(.room-directory,[hidden],dialog),.room-directory > :not(.room-dock)')) {
      enter(part, backwards);
    }
  } else {
    enter(pane, backwards);
  }
}

function enter(element, backwards) {
  element.animate([
    {opacity:0,transform:'translateX('+(backwards ? -12 : 12)+'px)'},
    {opacity:1,transform:'none'},
  ], {duration:210,easing});
}

export function bindMenu(shell) {
  const button = shell.querySelector('#menu');
  const sidebar = shell.querySelector('.sidebar');
  let closing;
  function toggle(open) {
    if (closing) {
      closing.onfinish = null;
      closing.cancel();
      closing = null;
    }
    button.setAttribute('aria-expanded',String(open));
    if (open || reduced()) {
      shell.classList.toggle('menu-open',open);
      return;
    }
    closing = sidebar.animate([{opacity:1},{opacity:0,transform:'translateY(-6px)'}],{duration:140,easing});
    closing.onfinish = () => {
      shell.classList.remove('menu-open');
      closing = null;
    };
  }
  button.onclick = () => toggle(button.getAttribute('aria-expanded') !== 'true');
  shell.addEventListener('keydown',event=>{
    if (event.key==='Escape' && button.offsetWidth && button.getAttribute('aria-expanded')==='true' && !shell.querySelector('dialog[open]')) {
      button.focus();
      toggle(false);
    }
  });
}

// Native close restores focus immediately. Only defer disposal during the CSS exit.
export function removeClosedDialog(event) {
  const dialog = event.currentTarget;
  dialog.inert = true;
  Promise.allSettled(dialog.getAnimations().map(animation=>animation.finished))
    .then(()=>dialog.remove());
}

// Remove obsolete rows immediately. Animate surviving rows into the freed space.
export function updateRows(container, html, key) {
  if (reduced() || !container.childElementCount) {
    container.innerHTML = html;
    return;
  }
  const height = container.offsetHeight;
  container.getAnimations().forEach(animation=>animation.cancel());
  const positions = new Map([...container.children].map(row=>[key(row),row.offsetTop]));
  container.innerHTML = html;
  const nextHeight = container.offsetHeight;
  if (height !== nextHeight) {
    container.animate([
      {height:height+'px',overflow:'clip'},
      {height:nextHeight+'px',overflow:'clip'},
    ],{duration:180,easing});
  }
  for (const row of container.children) {
    const old = positions.get(key(row));
    const dy = old == null ? 6 : old-row.offsetTop;
    if (!dy) continue;
    row.animate([
      {opacity:old == null ? 0 : 1,transform:'translateY('+Math.max(-40,Math.min(40,dy))+'px)'},
      {opacity:1,transform:'none'},
    ],{duration:180,easing});
  }
}
