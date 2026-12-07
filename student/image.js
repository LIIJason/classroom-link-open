const bridge = window.classroomImage;
const container = document.querySelector('#classroom-image');
const smaller = document.querySelector('#zoom-out');
const larger = document.querySelector('#zoom-in');
const reset = document.querySelector('#zoom-fit');
const level = document.querySelector('#zoom-level');
const minZoom = 0.25;
const maxZoom = 4;
const step = 1.25;
let newest, displayedImage;
let zoom = 1;

function close() { bridge.report({action:'close'}); }
window.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });

function layoutImage() {
  if (!displayedImage) return;
  const fit = Math.min(container.offsetWidth / displayedImage.naturalWidth, container.offsetHeight / displayedImage.naturalHeight);
  displayedImage.style.width = Math.max(1, Math.floor(displayedImage.naturalWidth * fit * zoom)) + 'px';
  displayedImage.style.height = Math.max(1, Math.floor(displayedImage.naturalHeight * fit * zoom)) + 'px';
  level.value = Math.round(zoom * 100) + '%';
  smaller.disabled = zoom === minZoom;
  larger.disabled = zoom === maxZoom;
  reset.disabled = zoom === 1;
}

function fitImage() {
  zoom = 1;
  layoutImage();
  container.scrollTo(0, 0);
}

function changeZoom(factor, pointer) {
  if (!displayedImage) return;
  const nextZoom = Math.max(minZoom, Math.min(maxZoom, zoom * factor));
  if (nextZoom === zoom) return;
  const viewport = container.getBoundingClientRect();
  const before = displayedImage.getBoundingClientRect();
  const x = pointer?.clientX ?? viewport.left + viewport.width / 2;
  const y = pointer?.clientY ?? viewport.top + viewport.height / 2;
  zoom = nextZoom;
  layoutImage();
  const after = displayedImage.getBoundingClientRect();
  container.scrollBy(
    after.left + (x - before.left) * after.width / before.width - x,
    after.top + (y - before.top) * after.height / before.height - y,
  );
}

smaller.onclick = () => changeZoom(1 / step);
larger.onclick = () => changeZoom(step);
reset.onclick = fitImage;
container.addEventListener('wheel', event => {
  if (!displayedImage || !event.deltaY) return;
  event.preventDefault();
  changeZoom(event.deltaY < 0 ? step : 1 / step, event);
}, {passive:false});
new ResizeObserver(layoutImage).observe(container);

bridge.onImage(async ({id, mime, imageBase64}) => {
  newest = id;
  const image = new Image();
  image.alt = '课堂截图';
  image.src = `data:${mime};base64,${imageBase64}`;
  try {
    await image.decode();
    if (newest !== id) return;
    container.replaceChildren(image);
    displayedImage = image;
    fitImage();
    bridge.report({id, action:'displayed'});
  } catch {
    if (newest === id) bridge.report({id, action:'failed'});
  }
});
