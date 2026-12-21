// Orientation changes affect controls only. Keep each media element and stream mounted.
export function mountViewerControls(surface) {
  const main = surface.closest('.watch-main');
  const rail = document.querySelector('#class-rail');
  const notes = main.querySelector('#class-notes');
  const classesButton = main.querySelector('#toggle-rail');
  const notesButton = main.querySelector('#toggle-notes');
  const settings = main.querySelector('#watch-settings');
  const controller = new AbortController();
  const {signal} = controller;
  // Older mobile browsers do not group details elements by name.
  if (!('name' in settings)) {
    const rooms = main.querySelector('.quick-rooms');
    settings.addEventListener('toggle',()=>{ if (settings.open) rooms.open=false; },{signal});
    rooms.addEventListener('toggle',()=>{ if (rooms.open) settings.open=false; },{signal});
  }
  const landscape = matchMedia('(orientation:landscape) and (pointer:coarse) and (max-height:600px)');
  const narrow = matchMedia('(max-width:850px)');
  let portraitNotes = true, portraitSettings = false, idleTimer;
  function syncButtons() {
    classesButton.setAttribute('aria-expanded', !rail.hidden);
    notesButton.setAttribute('aria-expanded', !notes.hidden);
  }
  function layout() {
    const mode = landscape.matches ? 'landscape' : narrow.matches ? 'portrait' : 'desktop';
    if (main.dataset.layout === mode) return;
    if (main.dataset.layout === 'portrait') portraitSettings = settings.open;
    settings.open = mode === 'portrait' && portraitSettings;
    main.dataset.layout = mode;
    wake();
    rail.hidden = true;
    notes.hidden = !notesButton.disabled && (mode !== 'portrait' || !portraitNotes);
    syncButtons();
  }
  layout();
  landscape.addEventListener('change', layout, {signal});
  narrow.addEventListener('change', layout, {signal});

  function closeDrawer() {
    if (!rail.hidden) rail.hidden = true;
    if (main.dataset.layout !== 'portrait' && !notesButton.disabled) notes.hidden = true;
    syncButtons();
  }
  classesButton.onclick = () => {
    if (notesButton.disabled) return;
    const open = rail.hidden;
    closeDrawer();
    rail.hidden = !open;
    syncButtons();
    if (open) rail.querySelector('input').focus();
  };
  rail.querySelector('.dismiss').onclick = () => { closeDrawer(); classesButton.focus(); };
  notesButton.onclick = () => {
    if (notesButton.disabled) return;
    rail.hidden = true;
    notes.hidden = !notes.hidden;
    if (main.dataset.layout === 'portrait') portraitNotes = !notes.hidden;
    syncButtons();
  };
  notes.querySelector('.dismiss').onclick = () => {
    if (!notesButton.disabled) { notesButton.click(); notesButton.focus(); }
  };
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('#class-rail,#class-notes,#toggle-rail,#toggle-notes')) closeDrawer();
  }, {signal});
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { closeDrawer(); settings.open = false; }
  }, {signal});

  function wake() {
    main.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (main.dataset.layout !== 'portrait' && rail.hidden && notes.hidden && !settings.open &&
          !main.querySelector(':focus-visible,#call-actions:not([hidden]),#retry-watch:not([hidden]),#resume-audio:not([hidden])') &&
          !surface.hasAttribute('data-zoomed') && !surface.hasAttribute('data-small-dragging') &&
          surface.querySelector('#screen-video').readyState >= 2) main.classList.add('idle');
    }, 4000);
  }
  for (const event of ['pointermove','pointerdown','focusin','keydown']) main.addEventListener(event, wake, {signal});
  main.addEventListener('click', event => {
    if (main.dataset.layout==='landscape' && !event.target.closest('button') && surface.contains(event.target)) settings.open=false;
  }, {signal});
  surface.querySelector('#screen-video').addEventListener('playing', wake, {signal});
  surface.querySelector('#screen-video').addEventListener('emptied', wake, {signal});
  settings.addEventListener('toggle', wake, {signal});
  const zoom = bindZoom(surface, signal);
  return {
    setMain: zoom.setMain,
    dispose() {
      clearTimeout(idleTimer);
      controller.abort();
      zoom.dispose();
      rail.hidden = true;
    },
  };
}

function bindZoom(surface, signal) {
  const resetButton = surface.querySelector('#reset-zoom');
  let video = surface.querySelector('#screen-video'), source = 'screen';
  let scale = 1, x = 0, y = 0, gesture;
  function reset() {
    gesture = null;
    video.style.removeProperty('transform');
    scale = 1;
    x = y = 0;
    resetButton.hidden = true;
    surface.removeAttribute('data-zoomed');
  }
  function setMain(next, name) {
    if (video === next && source === name) return;
    reset();
    video = next;
    source = name;
  }
  function pan(nextX, nextY) {
    const w = surface.clientWidth, h = surface.clientHeight;
    // Use the contained picture, excluding letterbox bars, to bound panning.
    const fit = Math.min(w/video.videoWidth, h/video.videoHeight);
    const limitX = Math.max(0, (video.videoWidth*fit*scale-w)/2);
    const limitY = Math.max(0, (video.videoHeight*fit*scale-h)/2);
    x = Math.max(-limitX, Math.min(limitX, nextX));
    y = Math.max(-limitY, Math.min(limitY, nextY));
    video.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    resetButton.textContent = scale.toFixed(1)+'× · 复位';
    resetButton.hidden = scale === 1;
    surface.toggleAttribute('data-zoomed', scale > 1);
  }
  function point(touches) {
    const [a,b=a] = touches;
    const rect = surface.getBoundingClientRect();
    return {
      x:(a.clientX+b.clientX-rect.left-rect.right)/2,
      y:(a.clientY+b.clientY-rect.top-rect.bottom)/2,
      distance:Math.max(1,Math.hypot(b.clientX-a.clientX,b.clientY-a.clientY)),
    };
  }
  function start(event) {
    const touches = [...event.touches];
    gesture = null;
    if (!touches.length || touches.length>2 || !video.videoWidth ||
        touches.some(t=>!surface.contains(t.target) || t.target.closest('button'))) return;
    if (touches.length===1 && scale===1) return;
    if (event.cancelable) event.preventDefault();
    gesture = {...point(touches), scale, offsetX:x, offsetY:y, count:touches.length};
  }
  surface.addEventListener('touchstart', start, {passive:false,signal});
  surface.addEventListener('touchend', start, {passive:false,signal});
  surface.addEventListener('touchcancel', ()=>{gesture=null;}, {signal});
  surface.addEventListener('touchmove', event => {
    if (!gesture || event.touches.length!==gesture.count) return;
    if (event.cancelable) event.preventDefault();
    const next = point(event.touches);
    scale = Math.min(4,Math.max(1,gesture.scale*next.distance/gesture.distance));
    const ratio = scale/gesture.scale;
    pan(next.x-(gesture.x-gesture.offsetX)*ratio,next.y-(gesture.y-gesture.offsetY)*ratio);
  }, {passive:false,signal});
  surface.addEventListener('pointerdown', event => {
    if (event.pointerType!=='mouse' || event.button!==0 || scale===1 || event.target.closest('button')) return;
    surface.setPointerCapture(event.pointerId);
    gesture = {id:event.pointerId, x:event.clientX-x, y:event.clientY-y};
  }, {signal});
  surface.addEventListener('pointermove', event => {
    if (gesture?.id===event.pointerId) pan(event.clientX-gesture.x,event.clientY-gesture.y);
  }, {signal});
  surface.addEventListener('lostpointercapture', event => {
    if (gesture?.id===event.pointerId) gesture=null;
  }, {signal});
  resetButton.onclick = reset;
  const observer = new ResizeObserver(reset);
  observer.observe(surface);
  return {setMain,dispose:()=>observer.disconnect()};
}
