import { selectedRoute } from './watch-route.js';

const sampleInterval = 2000;
const directSamplesToRestore = 3;
const relayVideo = { maxBitrate:350_000, maxFramerate:15 };

export function monitorCallVideo(peer, sender, onRoute) {
  let stopped = false;
  let sampling = false;
  let directSamples = 0;
  let originalEncoding;

  async function sample() {
    if (stopped) return;
    if (peer.connectionState !== 'connected') {
      directSamples = 0;
      return;
    }
    if (sampling) return;
    sampling = true;
    try {
      const stats = await peer.getStats().catch(() => undefined);
      const route = stats ? selectedRoute(stats) : 'unknown';
      if (stopped || peer.connectionState !== 'connected') return;
      onRoute?.(route);
      directSamples = route === 'direct' ? directSamples + 1 : 0;
      if (route === 'relay' && !originalEncoding) {
        const settings = sender.track.getSettings();
        const {width, height} = settings;
        const scale = width && height ? Math.max(Math.max(width,height)/640,Math.min(width,height)/360,1) : 2;
        const parameters = sender.getParameters();
        const [encoding] = parameters.encodings ?? [];
        if (!encoding) return;
        const baseline = {
          maxBitrate:encoding.maxBitrate,
          maxFramerate:encoding.maxFramerate,
          scaleResolutionDownBy:encoding.scaleResolutionDownBy,
        };
        encoding.maxBitrate = Math.min(relayVideo.maxBitrate, baseline.maxBitrate ?? Infinity);
        encoding.maxFramerate = Math.min(relayVideo.maxFramerate, baseline.maxFramerate ?? Infinity);
        encoding.scaleResolutionDownBy = Math.max(scale, baseline.scaleResolutionDownBy ?? 1);
        await sender.setParameters(parameters);
        originalEncoding = baseline;
      } else if (route === 'direct' && originalEncoding && directSamples >= directSamplesToRestore) {
        const parameters = sender.getParameters();
        const [encoding] = parameters.encodings ?? [];
        if (!encoding) return;
        for (const [key, value] of Object.entries(originalEncoding)) {
          if (value === undefined) delete encoding[key];
          else encoding[key] = value;
        }
        await sender.setParameters(parameters);
        originalEncoding = undefined;
      }
    } catch {
      // Negotiation and route changes can temporarily invalidate stats or encoder parameters.
      directSamples = 0;
    } finally {
      sampling = false;
    }
  }

  const timer = setInterval(sample, sampleInterval);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
