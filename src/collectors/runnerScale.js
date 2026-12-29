import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function json(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const stamp = t => Number.isSafeInteger(t) && t > 0;

// The hub has the sampler's per-run index. Peers only receive their eligible count.
// Never expose the full scan (which also contains unrelated repository names).
export function waitingRuns(scan) {
  const runs = [];
  for (const [repo, ids] of Object.entries(scan?.active ?? {})) {
    if (!/^[\w.-]+$/.test(repo) || !Array.isArray(ids)) continue;
    for (const id of ids) {
      if (!stamp(id)) continue;
      const row = scan.counts?.[id];
      if (!stamp(row?.[0]) || !Array.isArray(row[1])) continue;
      const [pc, server] = row[1];
      if (count(pc) && count(server) && (pc || server)) runs.push({ repo, id, at: row[0], pc, server });
    }
  }
  return runs;
}

export async function readScale(root, dir = `/run/user/${process.getuid?.()}/issue-triage`) {
  const [queue, report, scan, history] = await Promise.all([
    json(join(dir, 'ci-queue.json')), json(join(root, '.scale-report.json')), json(join(dir, 'ci-scan.json')),
    json(join(root, '.ci-history.json')),
  ]);
  return {
    queue: stamp(queue?.at) && count(queue.queued) ? { at: queue.at, queued: queue.queued,
      ...(count(queue.heavy) && count(queue.light) && queue.heavy + queue.light <= queue.queued
        ? { heavy: queue.heavy, light: queue.light } : {}) } : null,
    decision: stamp(report?.at) && typeof report.reason === 'string'
      ? { at: report.at, reason: report.reason.slice(0, 400) } : null,
    runs: waitingRuns(scan),
    history: stamp(history?.at) && Array.isArray(history.days) && history.days.length === 7
      ? history : null,
  };
}
