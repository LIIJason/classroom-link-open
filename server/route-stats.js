import { isIP } from 'node:net';

// Only categorical measurements survive signaling. Never retain SDP or socket references.
export function createRouteStats(now = Date.now) {
  const active = new Set(), recent = [];
  function begin(classroomId, mode) {
    const row = { classroomId, mode, relayMs:0, teacher:0, student:0 };
    active.add(row);
    function settle() {
      if (row.since !== undefined) row.relayMs += Math.max(0,now()-row.since);
      delete row.since;
    }
    return {
      candidate(device, value) {
        const key = device ? 'student' : 'teacher';
        for (const match of value.matchAll(/^(?:a=)?candidate:\S+ +\d+ +\S+ +\d+ +(\S+) +\d+ +typ +(?:host|srflx|prflx)\b/gim)) {
          const version = isIP(match[1]);
          row[key] |= version === 6 ? 2 : version === 4 ? 1 : 0;
        }
      },
      route(route, family, paused = false) {
        settle();
        row.current = route;
        if (route !== 'relay' && route !== 'direct') return;
        row.first ??= route;
        if (route === 'relay' && !paused) row.since = now();
        if (route === 'direct') {
          row.direct = true;
          row.currentFamily = family === 4 || family === 6 ? family : undefined;
          if (family === 4 || family === 6) row.family = family;
        }
      },
      pause(paused) {
        settle();
        if (!paused && row.current === 'relay') row.since = now();
      },
      failure(reason) {
        row.failure = reason === 'candidates-missing' ? 'address'
          : reason === 'connectivity-failed' ? 'connect' : 'other';
      },
      end() {
        if (!active.delete(row)) return;
        settle();
        recent.push(row);
        if (recent.length > 2000) recent.shift();
      },
    };
  }
  function snapshot() {
    const modes = {}, rooms = new Map();
    for (const mode of ['watch','voice','video']) modes[mode] = {
      total:0, firstDirect:0, firstRelay:0, converted:0, direct:0, v4:0, v6:0, address:0, connect:0, other:0,
    };
    const time = now();
    for (const row of [...recent,...active]) {
      const m = modes[row.mode];
      m.total++;
      if (row.first === 'direct') m.firstDirect++;
      if (row.first === 'relay') {
        m.firstRelay++;
        if (row.direct) m.converted++;
      }
      if (row.direct) {
        m.direct++;
        if (row.family) m['v'+row.family]++;
      } else if (row.failure) m[row.failure]++;
      const room = rooms.get(row.classroomId) ?? {classroomId:row.classroomId,relayMs:0};
      room.relayMs += row.relayMs + (row.since === undefined ? 0 : Math.max(0,time-row.since));
      room.teacher = row.teacher;
      room.student = row.student;
      room.route = row.current === 'direct' ? row.currentFamily ?? 'direct' : row.current === 'relay' ? 'relay' : 'unknown';
      rooms.set(row.classroomId,room);
    }
    return {modes, rooms:[...rooms.values()]};
  }
  return {begin,snapshot};
}
