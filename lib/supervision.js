// Workers launched by the service have no T3 completion callback to Neon.
// Observe each shared thread once. Only the supervisor decides the job outcome.
const live = j => j.thread_id && ['running', 'waiting'].includes(j.state);
const running = ['running', 'starting', 'queued', 'preparing'];

function statusOf(thread) {
  if (!thread) return 'unreachable';
  if (thread.pendingRequestCount) return 'waiting';
  if (thread.movedTo) return 'moved';
  if (running.includes(thread.status)) return 'running';
  if (thread.status === 'completed' && thread.pullRequests?.some(p => p.watching)) return 'watching PR';
  return thread.status;
}

export async function observeWorkers(run, jobs, machines) {
  const mine = jobs.all().filter(j => j.run_id === run.id && live(j));
  const byHost = Map.groupBy(mine, j => j.pick?.env ?? machines.localId);
  await Promise.all([...byHost].map(async ([env, group]) => {
    const here = env === machines.localId;
    let online = here || machines.get(env)?.reachable;
    let recent;
    if (online) {
      try { recent = await machines.recentThreads(env); }
      catch { online = here; } // The local CLI still works when MCP is offline.
    }
    for (const [id, members] of Map.groupBy(group, j => j.thread_id)) {
      let thread = recent?.get(id);
      if (online && !thread) {
        try { thread = (await machines.read(env, id)).thread; }
        catch { /* Record the loss of contact once, then retry on the next pass. */ }
      }
      const status = statusOf(thread);
      const turn = thread?.latestRunId ?? null;
      for (const j of members) {
        // A short turn may have started and finished between two observations.
        if (j.worker_status === status && (status === 'running' || j.worker_run === turn)) continue;
        const current = jobs.all().find(row => row.id === j.id);
        if (!current || !live(current) || current.thread_id !== id || current.pick?.env !== j.pick?.env) continue;
        jobs.set(j.id, { worker_status: status, worker_run: turn, worker_changed: Date.now() });
      }
    }
  }));
}

export function changesSince(jobs, since) {
  const changed = jobs.filter(j => live(j) && Math.max(j.started_at, j.worker_changed) > since);
  const byStatus = Map.groupBy(changed, j => j.worker_status ?? 'started');
  return [...byStatus].map(([status, rows]) => ({ status, jobs: rows.map(j => j.id) }));
}
