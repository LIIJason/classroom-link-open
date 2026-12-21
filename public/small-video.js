export function bindSmallVideoDrag(surface, button, swapSources) {
  let drag;
  let suppressClick = false;
  function swap() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return swapSources();
    const frames = [...surface.querySelectorAll('video')].filter(video =>
      !video.hidden && getComputedStyle(video).visibility === 'visible'
    ).map(video => [video, video.getBoundingClientRect()]);
    swapSources();
    for (const [video, from] of frames) {
      const to = video.getBoundingClientRect();
      if (!to.width || !to.height || from.width === to.width) continue;
      video.animate([
        {transformOrigin:'top left',transform:`translate(${from.left-to.left}px,${from.top-to.top}px) scale(${from.width/to.width},${from.height/to.height})`},
        {transformOrigin:'top left',transform:'none'}
      ], {duration:210,easing:'cubic-bezier(.2,.8,.2,1)'});
    }
  }

  function reset() {
    const pointerId = drag?.id;
    drag = undefined;
    surface.removeAttribute('data-small-dragging');
    surface.style.removeProperty('--drag-left');
    surface.style.removeProperty('--drag-top');
    if (pointerId !== undefined && button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
  }

  button.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || button.hidden) return;
    const rect = button.getBoundingClientRect();
    suppressClick = false;
    drag = {
      id:event.pointerId, x:event.clientX, y:event.clientY,
      offsetX:event.clientX-rect.left, offsetY:event.clientY-rect.top,
    };
    button.setPointerCapture(event.pointerId);
  };
  button.onpointermove = event => {
    if (drag?.id !== event.pointerId ||
        (!drag.moved && Math.hypot(event.clientX-drag.x, event.clientY-drag.y) < 6)) return;
    const area = surface.getBoundingClientRect();
    const width = Math.max(0, area.width-button.offsetWidth);
    const height = Math.max(0, area.height-button.offsetHeight);
    const left = Math.max(0, Math.min(width, event.clientX-area.left-drag.offsetX));
    const top = Math.max(0, Math.min(height, event.clientY-area.top-drag.offsetY));
    drag.moved = true;
    drag.left = left < width/2;
    drag.top = top < height/2;
    surface.style.setProperty('--drag-left', left+'px');
    surface.style.setProperty('--drag-top', top+'px');
    surface.setAttribute('data-small-dragging', '');
  };
  button.onpointerup = event => {
    if (drag?.id !== event.pointerId) return;
    const touch = event.pointerType === 'touch';
    const tap = touch && !drag.moved && Math.hypot(event.clientX-drag.x, event.clientY-drag.y) < 6;
    // Mobile browsers may omit the synthesized click just after a drag.
    // Handle touch taps here and suppress any click the browser also emits.
    suppressClick = touch || drag.moved;
    if (drag.moved) {
      surface.toggleAttribute('data-small-left', drag.left);
      surface.toggleAttribute('data-small-top', drag.top);
    }
    reset();
    if (tap && !button.hidden) swap();
  };
  button.onpointercancel = button.onlostpointercapture = event => {
    if (drag?.id === event.pointerId) reset();
  };
  button.onclick = event => {
    if (button.hidden || (suppressClick && (event.detail || event.pointerType))) return;
    swap();
  };
  return reset;
}
