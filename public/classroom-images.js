import {api} from './api.js';

const IMAGE_BYTES_LIMIT = 5 * 1024 * 1024;

function encode(canvas, type, quality = 0.94) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('无法生成图片'));
    }, type, quality);
  });
}

export async function downloadVideoFrame(video) {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  const image = await encode(canvas, 'image/png');
  const url = URL.createObjectURL(image);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'classroom-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function drawScreenshot(canvas, image, maxSide, type) {
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (type === 'image/jpeg') {
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

async function prepareImage(file) {
  if (!['image/png', 'image/jpeg'].includes(file.type)) throw new Error('请选择 PNG 或 JPG 截图');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('无法读取这张截图');
    const canvas = document.createElement('canvas');
    // Encode the pixels again so the upload excludes file metadata such as EXIF.
    drawScreenshot(canvas, image, 3840, file.type);
    const originalFormat = await encode(canvas, file.type);
    if (originalFormat.size <= IMAGE_BYTES_LIMIT) return originalFormat;

    drawScreenshot(canvas, image, 2560, 'image/jpeg');
    const compressed = await encode(canvas, 'image/jpeg', 0.9);
    if (compressed.size <= IMAGE_BYTES_LIMIT) return compressed;

    drawScreenshot(canvas, image, 1600, 'image/jpeg');
    const smaller = await encode(canvas, 'image/jpeg', 0.84);
    if (smaller.size <= IMAGE_BYTES_LIMIT) return smaller;
    throw new Error('截图压缩后仍超过 5 MB，请裁剪后再发送');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function mountImageMessage(classroomId, {onSent, notify}) {
  const input = document.querySelector('#image-file');
  const choose = document.querySelector('#choose-image');
  const chooseLabel = choose.querySelector('span');
  const status = document.querySelector('#image-file-status');
  const selection = document.querySelector('#image-selection');
  const preview = document.querySelector('#image-preview');
  const cancel = document.querySelector('#cancel-image');
  const duration = document.querySelector('#image-duration');
  const customDuration = document.querySelector('#image-duration-custom');
  const seconds = document.querySelector('#image-duration-seconds');
  const send = document.querySelector('#send-image');
  let selected, previewUrl, revision = 0, uploading = false, disposed = false;

  function updateDuration() {
    const custom = duration.value === 'custom';
    customDuration.hidden = !custom;
    seconds.required = custom;
  }
  duration.onchange = updateDuration;

  function clear() {
    selected = undefined;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    preview.removeAttribute('src');
    selection.hidden = true;
    duration.value = '';
    seconds.value = '';
    updateDuration();
    chooseLabel.textContent = '选择截图';
    status.textContent = 'PNG 或 JPG';
    send.disabled = true;
  }

  async function select(file) {
    if (uploading) return;
    const version = ++revision;
    clear();
    status.textContent = '正在处理图片…';
    try {
      const blob = await prepareImage(file);
      if (disposed || version !== revision) return;
      selected = {blob, id:crypto.randomUUID()};
      previewUrl = URL.createObjectURL(blob);
      preview.src = previewUrl;
      selection.hidden = false;
      chooseLabel.textContent = '更换截图';
      status.textContent = file.name;
      send.disabled = false;
    } catch (error) {
      if (!disposed && version === revision) {
        clear();
        notify(error.name === 'EncodingError' ? '无法读取这张截图' : error.message, true);
      }
    }
  }

  input.onchange = () => {
    const file = input.files[0];
    input.value = '';
    if (file) select(file);
  };
  choose.onclick = () => input.click();
  cancel.onclick = () => {
    revision++;
    input.value = '';
    clear();
    choose.focus();
  };
  send.onclick = async () => {
    if (!selected || uploading) return;
    if (duration.value === 'custom' && !seconds.reportValidity()) return;
    const displaySeconds = duration.value === 'custom' ? String(seconds.valueAsNumber) : duration.value;
    uploading = true;
    send.disabled = choose.disabled = cancel.disabled = duration.disabled = seconds.disabled = true;
    try {
      const headers = {'X-Message-Id':selected.id};
      if (displaySeconds) headers['X-Image-Display-Seconds'] = displaySeconds;
      const result = await api(`/classrooms/${classroomId}/messages/image`, selected.blob, {headers});
      if (!disposed) {
        onSent(result.message);
        clear();
      }
    } catch (error) {
      if (!disposed) notify(error.message, true);
    } finally {
      uploading = false;
      if (!disposed) {
        choose.disabled = cancel.disabled = duration.disabled = seconds.disabled = false;
        send.disabled = !selected;
      }
    }
  };
  return () => { disposed = true; clear(); };
}
