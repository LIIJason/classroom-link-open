import { readFile } from 'node:fs/promises';

export async function operationsStatus(directory) {
  if (!directory) return { enabled: false };
  try {
    const state = JSON.parse(await readFile(`${directory}/operations.json`, 'utf8'));
    if (!Number.isFinite(state.updatedAt)) throw new Error('Invalid status');
    return { ...state, enabled: true, stale: Date.now() - state.updatedAt > 120000 };
  } catch { return { enabled: true, stale: true, alerts: ['运维监测状态不可用'] }; }
}
