// A network event may shorten the backoff but never bypass the safety floor.
export function createRetryClock(now = Date.now, tolerance = 0) {
  let last = -Infinity, step = 0, next = 0;
  return {
    take(changed = false) {
      const time = now();
      if (time - last < 10_000 - tolerance || (!changed && time < next - tolerance)) return false;
      last = time;
      if (changed) step = 0;
      next = time + [30,60,120,300][Math.min(step++,3)] * 1000;
      return true;
    },
    reset() { step = next = 0; last = -Infinity; },
  };
}

export function listenNetwork(changed) {
  const network = navigator.connection;
  let timer, type = network?.type;
  function notify(event) {
    if (event.type === 'change' && type && type === network.type) return;
    type = network?.type;
    clearTimeout(timer);
    timer = setTimeout(changed, 1000);
  }
  window.addEventListener('online', notify);
  network?.addEventListener('change', notify);
  return () => {
    clearTimeout(timer);
    window.removeEventListener('online', notify);
    network?.removeEventListener('change', notify);
  };
}
