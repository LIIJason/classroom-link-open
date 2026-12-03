export const qualityModes = ['auto', 'smooth', 'standard', 'high'];
export const qualityNames = { auto: '自动', smooth: '流畅', standard: '标准', high: '高清' };
const profiles = {
  camera: [
    { width: 640, height: 360, fps: 30, bitrate: 650_000 },
    { width: 1280, height: 720, fps: 30, bitrate: 1_800_000 },
    { width: 1920, height: 1080, fps: 30, bitrate: 3_500_000 },
  ],
  screen: [
    { width: 1280, height: 720, fps: 12, bitrate: 900_000 },
    { width: 1920, height: 1080, fps: 15, bitrate: 2_000_000 },
    { width: 1920, height: 1080, fps: 20, bitrate: 3_000_000 },
  ],
};
export function videoProfile(source, level) { return profiles[source][level]; }
export function qualityLevel(mode) { return mode === 'smooth' ? 0 : mode === 'high' ? 2 : 1; }
export function encodingFor(source, level, settings) {
  const profile = videoProfile(source, level);
  return { maxBitrate: profile.bitrate, maxFramerate: profile.fps, scaleResolutionDownBy: Math.max(1, (settings.width || profile.width) / profile.width, (settings.height || profile.height) / profile.height) };
}
// 降档快，升档需持续稳定；缺少带宽估计时交由浏览器拥塞控制。
export function adaptQuality(state, source, bandwidth, limited) {
  const current = videoProfile(source, state.level);
  const poor = limited || (Number.isFinite(bandwidth) && bandwidth < current.bitrate * 0.85);
  if (poor) return { level: Math.max(0, state.level - 1), stable: 0 };
  const next = state.level < 2 && videoProfile(source, state.level + 1);
  const stable = next && Number.isFinite(bandwidth) && bandwidth > next.bitrate * 1.4 ? state.stable + 1 : 0;
  return stable >= 10 ? { level: state.level + 1, stable: 0 } : { ...state, stable };
}
