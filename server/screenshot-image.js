import {HttpError} from './auth.js';

const PIXELS_LIMIT = 16 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function dimensions(bytes, mime) {
  if (mime === 'image/png' && bytes.length >= 33 && bytes.subarray(0, 8).equals(pngSignature) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  if (mime !== 'image/jpeg' || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return;
  let offset = 2;
  while (offset + 3 < bytes.length && bytes[offset] === 0xff) {
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

export function validateScreenshot(bytes, mime) {
  const size = Buffer.isBuffer(bytes) && dimensions(bytes, mime);
  if (!size || !size[0] || !size[1]) throw new HttpError(400, '请上传有效的 PNG 或 JPG 截图');
  if (size[0] * size[1] > PIXELS_LIMIT) throw new HttpError(400, '截图分辨率过大');
}
