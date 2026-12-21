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
const relayProfiles = {
  camera: [
    { width: 640, height: 360, fps: 24, bitrate: 600_000 },
    { width: 640, height: 360, fps: 20, bitrate: 450_000 },
    { width: 640, height: 360, fps: 15, bitrate: 300_000 },
  ],
  screen: [
    { width: 1280, height: 720, fps: 10, bitrate: 800_000 },
    { width: 1280, height: 720, fps: 7, bitrate: 600_000 },
    { width: 1280, height: 720, fps: 5, bitrate: 450_000 },
  ],
};
export const relayQualityLabels = ['省流', '拥堵降档', '低带宽'];
export function videoProfile(source, level) { return profiles[source][level]; }
export function qualityLevel(mode) { return mode === 'smooth' ? 0 : mode === 'high' ? 2 : 1; }
export function encodingFor(source, level, settings, relayLevel = null) {
  const profile = relayLevel === null ? videoProfile(source, level) : relayProfiles[source][relayLevel];
  return { maxBitrate: profile.bitrate, maxFramerate: profile.fps, scaleResolutionDownBy: Math.max(1, (settings.width || profile.width) / profile.width, (settings.height || profile.height) / profile.height) };
}
// Each sample represents two seconds. Downgrade after sustained congestion and recover slowly.
export function adaptRelayQuality(state, source, bandwidth, limited) {
  const tiers = relayProfiles[source];
  const {level} = state;
  const known = Number.isFinite(bandwidth) && bandwidth > 0;
  const poor = limited || (known && bandwidth < tiers[level].bitrate * 0.85);
  const healthy = !limited && level > 0 && known && bandwidth > tiers[level - 1].bitrate * 1.2;
  const poorSamples = poor ? state.poorSamples + 1 : 0;
  const goodSamples = healthy ? state.goodSamples + 1 : 0;
  if (poorSamples >= 3 && level < tiers.length - 1) return {level:level + 1, poorSamples:0, goodSamples:0};
  if (goodSamples >= 10) return {level:level - 1, poorSamples:0, goodSamples:0};
  return {level, poorSamples:Math.min(poorSamples, 3), goodSamples};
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
