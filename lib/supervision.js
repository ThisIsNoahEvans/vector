import { readMarker } from './prompt.js';

// Workers launched by the service have no T3 completion callback to Neon.
// Observe each shared thread once. Only the supervisor decides the job outcome.
const live = j => j.thread_id && ['running', 'waiting'].includes(j.state);
const running = ['running', 'starting', 'queued', 'preparing'];

function statusOf(thread) {
  if (!thread) return 'unreachable';
  if (thread.settled || thread.archived || thread.archivedAt) return 'settled unfinished';
  if (thread.pendingRequestCount) return 'waiting';
  if (thread.movedTo) return 'moved';
  if (running.includes(thread.status)) return 'running';
  if (['completed', 'waiting'].includes(thread.status) && thread.pullRequests?.some(p => p.watching)) return 'watching PR';
  return thread.status;
}

const READS = 4; // threads read at once on each machine

/** Start work on every item, at most limit at a time. Returns a promise for each, in order. */
function inTurn(items, limit, work) {
  const waiting = items.map(() => Promise.withResolvers());
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      waiting[i].resolve(work(items[i]));
      await waiting[i].promise.catch(() => {});
    }
  };
  for (let n = 0; n < limit; n++) void lane();
  return waiting.map(w => w.promise);
}

/** What a thread is doing now, or null if there is nothing new to record. */
async function look(env, id, members, online, thread, machines) {
  let seen;
  if (online && !thread) {
    try { seen = await machines.read(env, id, { quick: true }); thread = seen.thread; }
    catch (e) {
      if (e.inconclusive) return null;
      // Otherwise record the loss of contact once, then retry on the next pass.
    }
  }
  const status = statusOf(thread);
  const turn = thread?.latestRunId ?? null;
  const prs = (thread?.pullRequests ?? []).map(p => [p.repository, p.number, p.state, !!p.watching]);
  const signature = JSON.stringify([status, turn, prs]);
  // Read the final line once per changed turn. Never store free text from
  // a worker in the dashboard or treat its report as verification.
  if (members.every(j => j.worker_snapshot === signature)) return null;
  let signal = status;
  let unread = false;
  if (['completed', 'waiting', 'idle', 'watching PR'].includes(status)) {
    try {
      seen ??= await machines.read(env, id, { quick: true });
      if (seen.thread.threadId !== id || (turn && seen.thread.latestRunId && seen.thread.latestRunId !== turn)) return null;
      const marker = readMarker(seen.text);
      if (marker?.state === 'DONE') signal = 'verify outcome';
      if (marker?.state === 'BLOCKED') signal = 'blocked';
      if (marker?.state === 'WAITING' && /\bslot\b/i.test(marker.detail)) signal = 'slot request';
    } catch (e) {
      if (e.inconclusive) return null;
      // Keep the snapshot unacknowledged so a failed detail read is retried.
      unread = true;
    }
  }
  return { signal, turn, signature, unread };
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
    // Read a few threads at once, so one that hangs does not hold up the rest,
    // but record what was seen in the usual order.
    const threads = [...Map.groupBy(group, j => j.thread_id)];
    const views = inTurn(threads, READS, ([id, members]) => look(env, id, members, online, recent?.get(id), machines));
    for (const [i, [id, members]] of threads.entries()) {
      const view = await views[i];
      if (!view) continue;
      const { signal, turn, signature, unread } = view;
      for (const j of members) {
        // A short turn may have started and finished between two observations.
        if (j.worker_snapshot === signature) continue;
        const current = jobs.all().find(row => row.id === j.id);
        if (!current || !live(current) || current.thread_id !== id || current.pick?.env !== j.pick?.env) continue;
        const changed = j.worker_status !== signal || j.worker_run !== turn || (!unread && j.worker_snapshot !== signature);
        if (!changed && unread) continue;
        jobs.set(j.id, { worker_status: signal, worker_run: turn, worker_snapshot: unread ? null : signature, worker_changed: Date.now() });
      }
    }
  }));
}

export function changesSince(jobs, since) {
  const changed = jobs.filter(j => live(j) && Math.max(j.started_at, j.worker_changed) > since);
  const byStatus = Map.groupBy(changed, j => j.worker_status ?? 'started');
  return [...byStatus].map(([status, rows]) => ({ status, jobs: rows.map(j => j.id) }));
}

// One row per actual worker, including all the issues of a linked group.
export function workerBoard(jobs) {
  const rows = [];
  for (const members of Map.groupBy(jobs.filter(live), j => j.thread_id).values()) {
    const j = members.find(m => m.worker_snapshot) ?? members[0];
    const status = j.worker_status ?? 'starting';
    const repos = [...new Set(members.map(m => m.issue_id.split('#')[0]))].sort();
    const prs = j.worker_snapshot ? JSON.parse(j.worker_snapshot)[2] : [];
    rows.push({
      repos, jobs: members.map(m => m.id), status, prs,
      thread: j.thread_id, environment: j.pick?.env,
      notes: members.filter(m => m.detail).map(m => [m.id, m.detail]),
      since: j.worker_changed ?? j.started_at,
    });
  }
  const priority = row => ['verify outcome', 'blocked', 'settled unfinished', 'slot request'].includes(row.status) ? 0
    : ['running', 'watching PR', 'starting'].includes(row.status) ? 2 : 1;
  rows.sort((a, b) => priority(a) - priority(b) || a.since - b.since);
  return Object.fromEntries(Map.groupBy(rows, row => row.repos.join(' + ')));
}
