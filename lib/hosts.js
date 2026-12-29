import { activeThreads, clip } from '../monitor/src/notify/fleetSignals.js';

/** Compact view for Vector. Never include raw process, account or extension payloads. */
const percent = (n) => Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
const used = (r) => r?.total > 0 && Number.isFinite(r.used) ? percent(100 * r.used / r.total) : null;

export function hostOverview(snapshot, active = []) {
  const agents = snapshot.fleet?.agents;
  const hosts = snapshot.pcs.map((pc) => {
    const { id, status, seen, platform, uptime } = pc;
    const name = clip(pc.label || pc.hostname || id, 80);
    const machine = agents?.machines?.find((m) => m.id === id);
    const problems = [];
    if (status === 'offline') problems.push('Offline');
    if (status === 'stale') problems.push('Reports overdue');
    if (status === 'online') {
      for (const [key, reading] of Object.entries(machine?.readings ?? {})) {
        if (reading && ['warn', 'critical'].includes(reading.state)) problems.push(key + ' · ' + reading.text);
      }
      if (id === 'local') problems.push(...active);
    }
    const threads = status === 'online' ? activeThreads(pc)?.slice(0, 100)
      .map(({ id, state, title, project }) => ({ id, state, title, project })) ?? null : null;
    return { id, name, platform: clip(platform, 32), uptime, status, seen, transport: id === 'local' ? 'Hub' : pc.transport || 'SSH',
      cpu: percent(pc.cpu), memory: used(pc.memory), disk: used(pc.disk), problems: [...new Set(problems)], threads };
  });
  return { at: snapshot.ts, hosts, waiting: agents?.inbox?.filter((i) => !i.stale && ['input', 'question', 'approval'].includes(i.kind)) ?? [] };
}
