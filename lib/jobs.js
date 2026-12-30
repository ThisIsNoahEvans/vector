import { workers } from './linked.js';
import { requiredOs, platformProblem } from './platform.js';
import { getSettings } from './db.js';
import { workerPrompt, readMarker, NUDGE } from './prompt.js';
import { allowed, banned, choose, pickable, resolvePick } from './routing.js';
import { capacity, rankMachines } from './machines.js';
import { issueState } from './github.js';

// Older queued picks predate requiredEnv. Once launched, keep approval separate from placement.
export const requiredEnv = (job) => job.requested ? job.requested.env ?? null : job.pick && 'requiredEnv' in job.pick
  ? job.pick.requiredEnv : (!job.thread_id || !job.auto ? job.pick?.env : null);
export const modelFixed = (job) => Boolean(job.requested?.model || job.requested?.effort || (!job.auto && job.pick?.model));

const ACTIVE = new Set(['running', 'queued', 'starting', 'preparing']);
const BUSY = ['starting', 'running', 'waiting']; // states that hold a slot
const NUDGE_AFTER = 5 * 60_000;
const WAITING_NUDGE_AFTER = 45 * 60_000;
const MAX_NUDGES = 3;
const UNREACHABLE_MS = 30 * 60_000; // a sleeping laptop gets this long before the owner is told
export const UNDO_MS = 10_000; // an approval can be withdrawn this long before its thread starts

export function scheduleApproval(work) {
  setTimeout(() => work().catch((e) => console.warn(e.message)), UNDO_MS + 100);
}

/** Decide what a job should become from what T3 and GitHub say. Pure, so the rules can be tested. */
export function nextState({ job, thread, closed, marker, now }) {
  if (closed && !ACTIVE.has(thread.status)) return { state: 'done', detail: 'Issue closed' };
  if (ACTIVE.has(thread.status)) return { state: 'running', detail: null, idle_since: null };
  if (thread.status === 'waiting') return { state: 'needs_you', detail: 'The agent asked a question in its thread' };
  if (['failed', 'interrupted', 'cancelled', 'rolled_back'].includes(thread.status)) return { state: 'needs_you', detail: `The thread was ${thread.status}` };
  if (marker?.state === 'BLOCKED') return { state: 'needs_you', detail: marker.detail || 'The agent is blocked' };
  if (marker?.state === 'DONE') return { state: 'needs_you', detail: 'The agent says it is done, but the issue is still open' };
  const idle = job.idle_since ?? now;
  const watching = thread.pullRequests?.some((p) => p.watching);
  const patience = watching || marker?.state === 'WAITING' ? WAITING_NUDGE_AFTER : NUDGE_AFTER;
  if (now - idle < patience) return { state: 'waiting', detail: marker?.detail || (watching ? 'Watching its pull request' : 'Paused between turns'), idle_since: idle };
  if (job.nudges >= MAX_NUDGES) return { state: 'needs_you', detail: `Stopped short after ${MAX_NUDGES} reminders to carry on` };
  return { state: 'running', nudge: true, idle_since: null };
}

export function createJobs({ db, machines, onChange, tellOrchestrator }) {
  // Track actual start calls, not time spent queued, approved or reserved.
  // A restart already moves unconfirmed starts to needs_you.
  const launchingAt = new Map();
  const hydrate = (j) => ({ ...j, ...(launchingAt.has(j.id) ? { launchingAt: launchingAt.get(j.id) } : {}), requested: j.requested && JSON.parse(j.requested), suggested: j.suggested && JSON.parse(j.suggested), pick: j.pick && JSON.parse(j.pick), auto: Boolean(j.auto) });
  const read = (where, ...args) => db.prepare(`SELECT * FROM jobs ${where} ORDER BY id DESC`).all(...args).map(hydrate);
  /** Every job ever. Only for showing the history: anything that decides or supervises uses a narrower read below. */
  const all = () => read('');
  /** Unfinished jobs, which are all that limits, machine room and supervision depend on. Always read afresh.
   *  The index holds only these, so finished jobs cost nothing. */
  const live = () => read("INDEXED BY one_live_job WHERE state NOT IN ('done', 'cancelled')");
  const ofRun = (id) => read('WHERE run_id = ?', id);
  const liveOrEndedSince = (at) => read("WHERE state NOT IN ('done', 'cancelled') OR ended_at > ?", at);
  // SQLite would match the text '5' to job 5. Ids from a request must be numbers.
  const get = (id) => (typeof id === 'number' ? read('WHERE id = ?', id)[0] : undefined);
  const update = (id, patch) => {
    // Entering needs_you, or asking something new there, queues a message to the owner. Leaving it clears that.
    const was = db.prepare('SELECT state, detail FROM jobs WHERE id = ?').get(id);
    if (patch.state === 'needs_you' && (was.state !== 'needs_you' || (patch.detail ?? null) !== was.detail)) patch = { ...patch, notified: 0 };
    else if (patch.state && patch.state !== 'needs_you') patch = { ...patch, notified: null };
    const keys = Object.keys(patch);
    db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
    onChange();
  };
  const issueOf = (job) => {
    // A sync can move an issue to its repo's new name while this job is being handled, so trust the stored id over the one read earlier.
    const row = db.prepare('SELECT * FROM issues WHERE id = coalesce((SELECT issue_id FROM jobs WHERE id = ?), ?)').get(job.id ?? null, job.issue_id);
    const issue = JSON.parse(row.data);
    const ai = row.ai && JSON.parse(row.ai);
    return { row, issue, ai, needsOs: requiredOs(row.repo, issue, ai) };
  };

  /** The same choice the page shows: which machine, then which model on it. */
  const labelOf = (env, account) => machines.get(env)?.accounts.find((a) => a.id === account)?.label;
  /** Unfinished work per account label, which live limits do not fully show yet. */
  const assignedNow = () => {
    const n = {};
    for (const j of workers(live().filter(j => BUSY.includes(j.state)))) {
      const label = labelOf(j.pick?.env, j.pick?.account);
      if (label) n[label] = (n[label] ?? 0) + 1;
    }
    return n;
  };
  const repoOf = (j) => j.issue_id.split('#')[0];
  const placed = (env) => JSON.stringify({ env, label: machines.get(env)?.label ?? env });
  /** The machine last offered for a queued job, so a different destination can be shown later. */
  function suggest(id, env) {
    const job = get(id);
    if (job?.state === 'queued' && !job.thread_id && env && job.suggested?.env !== env) update(id, { suggested: placed(env) });
  }
  const roomOn = (env, jobs = live()) => capacity(machines.get(env) ?? { id: env }, { jobs, limit: getSettings(db).machineLimits[env] });
  /** Why a queued job must wait, or null if it may start. jobs includes any already given a place in this batch. */
  function hold(job, env, jobs) {
    const problem = platformProblem(machines.get(env)?.os, issueOf(job).needsOs);
    if (problem) return problem;
    const s = getSettings(db);
    const busy = jobs.filter((j) => BUSY.includes(j.state));
    if (s.paused) return 'paused';
    if (workers(busy).length >= s.maxRunning) return `${s.maxRunning} are already running`;
    if (workers(busy.filter((j) => repoOf(j) === repoOf(job))).length >= s.maxPerRepo) return `${s.maxPerRepo} already running in this project`;
    const { room, why } = roomOn(env, jobs);
    return room ? null : `${machines.get(env)?.label ?? 'that machine'}: ${why}`;
  }
  /**
   * A check for whether any of some queued jobs could start somewhere, without choosing models. It gives the same
   * answer as hold, but works out the limits once. It is a snapshot: take a new one after any await or write.
   */
  function roomNow() {
    const s = getSettings(db);
    const busy = live().filter((j) => BUSY.includes(j.state));
    if (s.paused || workers(busy).length >= s.maxRunning) return () => false;
    // Count workers within each project: one thread shared by two projects takes a place in both.
    const fullRepos = new Set([...Map.groupBy(busy, repoOf)].filter(([, list]) => workers(list).length >= s.maxPerRepo).map(([repo]) => repo));
    const hosts = machines.all().filter((m) => roomOn(m.id, busy).room);
    return (queued) => queued.some((j) => {
      if (fullRepos.has(repoOf(j))) return false;
      const able = hosts.filter((m) => (!j.pick?.env || j.pick.env === m.id) && m.projects.has(repoOf(j).toLowerCase()));
      if (!able.length) return false;
      const { needsOs } = issueOf(j);
      return able.some((m) => !platformProblem(m.os, needsOs));
    });
  }
  const anyRoom = (queued) => roomNow()(queued);
  async function plan(issueId, env, { assigned = assignedNow(), jobs = live(), hosts = machines.all() } = {}) {
    const { row, ai, needsOs } = issueOf({ issue_id: issueId });
    const ranking = rankMachines(hosts, { repo: row.repo, needsOs, jobs, limits: getSettings(db).machineLimits });
    if (!env && needsOs !== 'any' && !ranking.some((m) => m.ok)) {
      return { machines: ranking, choice: null, error: `No available machine has this project and the required OS (${needsOs})`, models: [] };
    }
    let choice = null;
    let error = null;
    try { choice = await choose(ranking, (id) => machines.get(id).accounts, { c: ai?.c ?? 6, stakes: ai?.complexity?.stakes, env, assigned, priority: getSettings(db).accountPriority }); } catch (e) { error = e.message; }
    return { machines: ranking, choice, error, models: choice ? pickable(machines.get(choice.env).accounts) : [] };
  }

  /** pick: null for all automatic, { env } to fix only the machine, or everything. */
  async function approve(issueId, { pick, note }) {
    if (pick?.env) {
      const m = machines.get(pick.env);
      if (!m) throw new Error('That machine is not linked');
      if (!m.projects.has(issueId.split('#')[0].toLowerCase())) throw new Error('That machine does not have this project');
      const problem = platformProblem(m.os, issueOf({ issue_id: issueId }).needsOs);
      if (problem) throw new Error(problem);
      if (pick.model) resolvePick(m.accounts, pick);
    } else if (pick) throw new Error('Choose a machine for that model');
    // Empty object means automatic. NULL is reserved for older jobs.
    const requested = pick ? { ...pick, label: machines.get(pick.env).label } : {};
    db.prepare('INSERT INTO jobs (issue_id, state, pick, auto, note, created_at, requested) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(issueId, 'queued', pick ? JSON.stringify({ ...pick, requiredEnv: pick.env }) : null, pick?.model ? 0 : 1, note ?? '', Date.now(), JSON.stringify(requested));
    db.prepare('UPDATE issues SET later = 0 WHERE id = ?').run(issueId);
    onChange();
  }

  async function launch(job) {
    const { row } = issueOf(job);
    try {
      if (await issueState(row.repo, row.number) === 'closed') return update(job.id, { state: 'done', detail: 'Already closed', ended_at: Date.now() });
      await machines.refresh({ patient: true });
      const { needsOs } = issueOf(job);
      if (needsOs !== 'any' && !machines.all().some((m) => (!job.pick?.env || job.pick.env === m.id)
        && m.reachable && m.os === needsOs && m.projects.has(row.repo.toLowerCase()) && m.accounts.length)) {
        return update(job.id, { state: 'queued', detail: `Waiting for a compatible ${needsOs} machine` });
      }
      let pick = job.pick;
      if (job.auto) { // decided now, not at approval: machines and quotas may have moved while this queued
        const { choice, error } = await plan(issueOf(job).row.id, job.pick?.env);
        if (error) throw new Error(error);
        const best = choice.ranked[0];
        if (!best) throw new Error('No account has quota left for this');
        pick = { env: choice.env, account: best.account, model: best.model, effort: best.effort };
      }
      const machine = machines.get(pick.env);
      if (!machine?.reachable) throw new Error(`${machine?.label ?? 'That machine'} is not answering`);
      const problem = platformProblem(machine.os, needsOs);
      if (problem) throw new Error(problem);
      const { room, why } = roomOn(pick.env, live().filter((j) => j.id !== job.id)); // it already counts as starting
      if (!room) return update(job.id, { state: 'queued', detail: `Waiting for ${machine.label}: ${why}` });
      await startWorker([job], pick);
    } catch (e) {
      // Never retried on its own: a timed-out start may still have made a thread.
      update(job.id, { state: 'needs_you', detail: `Could not start: ${e.message.slice(0, 400)}` });
    }
  }

  // Both managers use the same T3 launch and read back the worker on that host.
  async function startWorker(group, pick, supervisor, beforeStart) {
    const [lead] = group;
    const { row, issue } = issueOf(lead);
    const machine = machines.get(pick.env);
    const project = machine?.projects.get(row.repo.toLowerCase());
    const pending = () => group.filter(j => get(j.id).state === 'starting');
    let started;
    try {
      if (!machine?.reachable || !project?.projectId) throw new Error('Selected project is unavailable');
      if (group.some(j => requiredEnv(j) && requiredEnv(j) !== pick.env)) throw new Error('The owner chose another machine');
      const resolved = resolvePick(machine.accounts, pick);
      for (const j of group) update(j.id, { pick: JSON.stringify({ ...pick, requiredEnv: requiredEnv(j) ?? null, label: machine.label }),
        suggested: placed(pick.env), override_reason: null });
      const slug = issue.title.toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-$/, '');
      const instructions = group.length > 1
        ? 'Handle every approved issue below together. Use one worktree and one PR per repository closing all its listed issues. Only the first worktree is already prepared.\n\n' : '';
      for (const j of group) launchingAt.set(j.id, Date.now());
      started = await machines.start({
        env: pick.env, project, jobId: lead.id, base: issue.base, pick: resolved, branch: `issue-${row.number}-${slug}-t${lead.id}`,
        title: `${project.title} #${row.number}: ${issue.title}`.slice(0, 120),
        prompt: instructions + group.map(j => brief(j, supervisor)).join('\n\n'), beforeStart,
      });
      if (started === null && beforeStart) {
        // No launch was sent. Restore the original choices for the next pass.
        for (const j of pending()) update(j.id, { state: 'queued', pick: j.pick ? JSON.stringify(j.pick) : null });
        return;
      }
      const { thread } = await machines.read(pick.env, started.threadId);
      if (['failed', 'interrupted', 'cancelled', 'rolled_back'].includes(thread.status))
        throw new Error(`Worker was ${thread.status} during launch`);
      if (!started.threadId || thread.threadId !== started.threadId || thread.projectId !== project.projectId)
        throw new Error('T3 did not confirm the worker on the selected project');
      delete machine.launchPausedUntil;
      for (const j of pending()) update(j.id, { state: 'running', thread_id: started.threadId, link: started.link, started_at: Date.now(), detail: null });
      const withdrawn = group.filter(j => get(j.id).state === 'cancelled');
      if (withdrawn.length) {
        const message = `The owner withdrew ${withdrawn.map(j => j.issue_id).join(', ')} during launch. Stop work on those issues immediately. Continue only the remaining approved issues, if any.`;
        await machines.queue(pick.env, started.threadId, message).catch(e => console.warn('withdrawal:', e.message));
      }
    } catch (e) {
      if (launchingAt.has(lead.id) && (e.name === 'TimeoutError' || /timed? ?out/i.test(e.message))) {
        machine.launchPausedUntil = Date.now() + 3 * 60_000;
      }
      // A timeout may have created a worker. Never silently start a second one.
      for (const j of pending()) update(j.id, { state: 'needs_you', link: started?.link ?? null,
        detail: `Check T3 on ${machine?.label ?? pick.env} before retrying: ${e.message.slice(0, 300)}` });
    } finally {
      for (const j of group) launchingAt.delete(j.id);
    }
  }

  let launching = Promise.resolve();
  function pump() {
    const s = getSettings(db);
    if (s.paused || s.manager !== 'single') return;
    const jobs = live().reverse();
    const busy = jobs.filter((j) => BUSY.includes(j.state));
    let room = null;
    for (const job of jobs.filter((j) => j.state === 'queued' && !j.run_id && Date.now() - j.created_at >= UNDO_MS)) {
      if (workers(busy).length >= s.maxRunning) return;
      if (workers(busy.filter((j) => repoOf(j) === repoOf(job))).length >= s.maxPerRepo) continue;
      const { needsOs } = issueOf(job);
      if ((requiredEnv(job) || needsOs !== 'any') && !(room ??= roomNow())([job])) continue;
      busy.push(job);
      update(job.id, { state: 'starting', detail: null });
      room = null; // that start may have taken the last place
      launching = launching.then(() => launch(job)); // in turn, so each sees where the last one went
    }
  }

  async function check(job) {
    const { row } = issueOf(job);
    const env = job.pick?.env ?? machines.localId;
    const closed = await issueState(row.repo, row.number) === 'closed';
    let seen;
    try { seen = await machines.read(env, job.thread_id, { quick: true }); } catch (e) {
      if (e.inconclusive) return console.warn(`job ${job.id}:`, e.message);
      if (closed) return update(job.id, { state: 'done', detail: 'Issue closed', ended_at: Date.now() });
      const since = job.unreachable_since ?? Date.now();
      const long = Date.now() - since > UNREACHABLE_MS;
      const where = job.pick?.label ?? 'this PC';
      const patch = { unreachable_since: since, detail: `Cannot reach the thread on ${where}`, ...(long ? { state: 'needs_you' } : {}) };
      if (Object.keys(patch).some((k) => patch[k] !== job[k])) update(job.id, patch);
      return console.warn(`job ${job.id}:`, e.message);
    }
    const next = nextState({ job, thread: seen.thread, closed, marker: readMarker(seen.text), now: Date.now() });
    if (next.nudge) await machines.queue(env, job.thread_id, NUDGE);
    const patch = { state: next.state, detail: next.detail ?? null, unreachable_since: null };
    if ('idle_since' in next) patch.idle_since = next.idle_since;
    if (next.nudge) patch.nudges = job.nudges + 1;
    if (next.state === 'done') patch.ended_at = Date.now();
    if (Object.keys(patch).some((k) => (patch[k] ?? null) !== (job[k] ?? null))) update(job.id, patch);
  }

  /** needs_you is polled too, so replying inside T3 moves the job on by itself. */
  async function supervise() {
    const mine = live().filter((j) => j.thread_id && !j.run_id && ['running', 'waiting', 'needs_you'].includes(j.state));
    for (let i = 0; i < mine.length; i += 4) {
      await Promise.all(mine.slice(i, i + 4).map((j) => check(j).catch((e) => console.warn(`job ${j.id}:`, e.message))));
    }
  }

  // The owner action and the periodic retry can overlap while T3 is responding.
  const withdrawals = new Map();
  function notifyWithdrawal(job) {
    const id = job.id;
    if (!withdrawals.has(id)) {
      const delivery = tellOrchestrator(job, `The owner withdrew job ${id} (${job.issue_id}). If its thread is shared, remove only this job and continue the others. Otherwise stop its worker thread, leave nothing half deployed, and do not work on it again.`)
        .then(() => update(id, { withdrawal_pending: null }))
        .finally(() => withdrawals.delete(id));
      withdrawals.set(id, delivery);
    }
    return withdrawals.get(id);
  }

  async function act(id, action, message) {
    const job = get(id);
    if (!job) throw new Error('No such job');
    if (action === 'cancel' && job.run_id) {
      if (['done', 'cancelled'].includes(job.state)) throw new Error('That one has finished');
      update(id, { state: 'cancelled', ended_at: Date.now(), withdrawal_pending: 1 });
      return notifyWithdrawal(get(id)).catch(e => console.warn('withdrawal:', e.message));
    }
    if (action === 'cancel') {
      if (job.state !== 'queued' && !(job.state === 'needs_you')) throw new Error('Stop a running thread from T3 itself');
      return update(id, { state: 'cancelled', ended_at: Date.now() });
    }
    if (action === 'retry') {
      if (job.state !== 'needs_you' || job.thread_id) throw new Error('Only a job that never started can be retried');
      return update(id, { state: 'queued', detail: null, });
    }
    if (action === 'send' && job.run_id) return answer(job, message?.trim() || 'Carry on with your recommendation.', 'Issue Triage');
    if (action === 'send') {
      if (!job.thread_id) throw new Error('This job has no thread yet');
      await machines.send(job.pick?.env ?? machines.localId, job.thread_id, message?.trim() || NUDGE);
      return update(id, { state: 'running', nudges: 0, idle_since: null, detail: null });
    }
    throw new Error('Unknown action');
  }

  /** Take an answer from the page or the Grok bot to whoever is running the job. */
  async function answer(job, message, via) {
    if (!job.run_id && !job.thread_id) throw new Error('This job has no thread yet');
    if (job.run_id && job.state !== 'needs_you') throw new Error('This job is not waiting for an answer');
    if (job.run_id) await tellOrchestrator(job, `The owner answered on job ${job.id} (${job.issue_id}), through ${via}.\nYou asked: ${job.detail}\nThey said: ${message}\nCheck list first. Apply this only to that job and question if still current. Pass it only to its worker.`);
    else await machines.send(job.pick?.env ?? machines.localId, job.thread_id, message);
    db.prepare('INSERT INTO answers (job_id, via, question, message, at) VALUES (?, ?, ?, ?, ?)').run(job.id, via, job.detail, message, Date.now());
    // A withdrawal or a new question may have arrived while T3 queued the reply.
    const current = get(job.id);
    if (current.state !== job.state || current.detail !== job.detail || current.run_id !== job.run_id) return;
    update(job.id, { state: current.thread_id ? 'running' : 'queued', nudges: 0, idle_since: null, detail: 'Your answer was passed on' });
  }

  /* For the orchestrator. */
  const issue = (job) => issueOf(job).issue;
  /** batch carries on from one job to the next, so work is shared across accounts and machines. */
  const newBatch = () => ({ assigned: assignedNow(), jobs: live() });
  function metadata(job) {
    const { row, issue: i, ai, needsOs } = issueOf(job);
    const base = { needsOs, requiredEnvironmentId: requiredEnv(job), job: job.id, issue: job.issue_id, title: i.title, url: i.url, state: job.state, detail: job.detail, thread: job.thread_id, environment: job.thread_id ? job.pick?.env : undefined, workerStatus: job.worker_status ?? undefined };
    if (['done', 'cancelled'].includes(job.state)) return base;
    return { ...base, repo: row.repo, defaultBranch: i.base, summary: ai?.summary, risks: ai?.risks, difficulty: ai?.c, ownerNote: job.note || undefined, openPullRequests: i.prs.filter((x) => ['OPEN', 'DRAFT'].includes(x.state)).map((x) => x.url) };
  }
  async function describe(job, batch = newBatch()) {
    const base = metadata(job);
    if (['done', 'cancelled'].includes(job.state)) return base;
    // The supervisor doesn't need speculative model scores for blocked jobs.
    // The launcher still routes against current quotas when a slot opens.
    if (batch.supervised && job.state === 'queued' && !job.pick?.model) {
      const hosts = (batch.hosts ?? machines.all()).filter(m => (!job.pick?.env || m.id === job.pick.env)
        && m.reachable && m.accounts.length && m.projects.has(base.repo.toLowerCase()) && !platformProblem(m.os, base.needsOs));
      const waits = hosts.map(m => hold(job, m.id, batch.jobs));
      if (waits.length && waits.every(Boolean)) {
        const waitFor = new Set(waits).size === 1 ? waits[0] : 'No room on a compatible machine';
        return { ...base, startNow: false, waitFor };
      }
    }
    const { assigned } = batch;
    const p = job.pick?.model ? null : await plan(issueOf(job).row.id, job.pick?.env, batch);
    const best = p?.choice?.ranked[0];
    const env = job.pick?.env ?? p?.choice?.env;
    const label = best && labelOf(env, best.account);
    if (label) assigned[label] = (assigned[label] ?? 0) + 1;
    let start = {};
    if (job.state === 'queued') {
      const waitFor = p?.error ?? (env && (job.pick?.model || best) ? hold(job, env, batch.jobs) : 'no account has quota left');
      start = { startNow: !waitFor, waitFor: waitFor ?? undefined };
      if (!waitFor) batch.jobs = batch.jobs.map((j) => (j.id === job.id ? { ...j, state: 'starting', started_at: null, pick: { ...j.pick, env } } : j));
    }
    return { ...base, ...start,
      use: { fixed: Boolean(requiredEnv(job)), modelFixed: !job.auto && Boolean(job.pick?.model), environmentId: env, projectId: machines.get(env)?.projects.get(base.repo.toLowerCase())?.projectId, account: job.pick?.account ?? best?.account, model: job.pick?.model ?? best?.model, effort: job.pick?.effort ?? best?.effort, problem: p?.error ?? undefined } };
  }
  function verifyModel(env, account, model) {
    if (!env || !account || !model || banned(model)) return false;
    const machine = machines.get(env);
    if (!machine?.reachable) return false;
    const acc = machine.accounts?.find((a) => a.id === account);
    if (!acc) return false;
    if (acc.driver && !allowed(acc.driver, model)) return false;
    if (Array.isArray(acc.models) && !acc.models.some((m) => m.id === model)) return false;
    return true;
  }
  function refreshSharedWorker(env, threadId, { account, model }, { exclude } = {}) {
    if (!threadId || !verifyModel(env, account, model)) return false;
    const label = machines.get(env)?.label;
    let changed = false;
    for (const j of live()) {
      if (['done', 'cancelled', 'starting'].includes(j.state) || j.id === exclude) continue;
      if (j.thread_id !== threadId || j.pick?.env !== env) continue;
      if (modelFixed(j)) continue;
      const required = requiredEnv(j);
      if (required && required !== env) continue;
      const next = { ...j.pick, requiredEnv: required ?? null, env, label: label ?? j.pick?.label, account, model, effort: j.requested?.effort };
      const encoded = JSON.stringify(next);
      if (encoded !== JSON.stringify(j.pick)) {
        update(j.id, { pick: encoded });
        changed = true;
      }
    }
    return changed;
  }
  async function reconcileSharedWorker(group, env, threadId) {
    if (!env || !threadId || !machines.get(env)?.reachable) return false;
    const attached = group.filter(j => j.thread_id === threadId && j.pick?.env === env);
    if (!attached.some(j => !modelFixed(j))) return false;
    let seen;
    try { seen = (await machines.read(env, threadId))?.thread; } catch { return false; }
    if (seen?.threadId !== threadId || !seen.providerInstanceId || !seen.model) return false;
    return refreshSharedWorker(env, threadId, { account: seen.providerInstanceId, model: seen.model });
  }
  const placementMismatch = (list, target) => list.some(({ pick: p }) => (p?.env && p.env !== target?.env) ||
    (p?.model && (p.model !== target?.model || p.account !== target?.account || (p.effort && p.effort !== target?.effort))));
  // Reserve one launch for the whole component. An existing worker takes precedence.
  async function describeGroup(group, batch) {
    if (group.length === 1) return [await describe(group[0], batch)];
    const ids = group.map(j => j.id);
    const rows = group.map(j => ({ ...metadata(j), linkedJobs: ids }));
    let live = group.find(j => j.thread_id);
    let fixed = group.find(j => j.pick?.model);
    let pick = live?.pick ?? fixed?.pick ?? group.find(j => j.pick?.env)?.pick;
    const hosts = machines.all().filter(m => m.reachable && m.accounts.length && rows.every(r =>
      m.projects.has(r.repo.toLowerCase()) && !platformProblem(m.os, r.needsOs)));
    let conflict;
    if (group.some(j => j.state === 'starting')) conflict = 'worker starting';
    else if (getSettings(db).paused) conflict = 'paused';
    else if (group.some(j => j.thread_id && j.thread_id !== live.thread_id)) conflict = 'multiple workers already active';
    else if (placementMismatch(group, pick)) {
      if (!batch.readOnly && live?.pick?.env && group.every(j => !j.thread_id || j.pick?.env === live.pick.env)
        && await reconcileSharedWorker(group, live.pick.env, live.thread_id)) {
        group = group.map(j => get(j.id) ?? j);
        live = group.find(j => j.thread_id);
        fixed = group.find(j => j.pick?.model);
        pick = live?.pick ?? fixed?.pick ?? group.find(j => j.pick?.env)?.pick;
      }
      if (placementMismatch(group, pick)) conflict = 'incompatible machine or model choices';
    }
    if (!conflict && !hosts.some(m => !pick?.env || m.id === pick.env)) conflict = 'no compatible shared machine';
    else if (!conflict && group.some(j => j.state === 'needs_you')) conflict = 'waiting for an owner answer';
    const lead = live ?? group[0];
    let route;
    if (!conflict && !live) {
      const hardest = rows.reduce((a,b) => (a.difficulty ?? 6) >= (b.difficulty ?? 6) ? a : b);
      const candidate = { ...group.find(j => j.id === hardest.job), pick };
      const trial = { ...batch, hosts, assigned: { ...batch.assigned } };
      route = await describe(candidate, trial);
      conflict = route.waitFor ?? group.map(j => hold(j, route.use.environmentId, batch.jobs)).find(Boolean);
      if (!conflict) {
        batch.assigned = trial.assigned;
        batch.jobs = batch.jobs.map(j => ids.includes(j.id)
          ? { ...j, state: 'starting', thread_id: 'reserved-' + lead.id, pick: { env: route.use.environmentId } } : j);
      }
    }
    return rows.map(r => {
      if (r.state !== 'queued') return r;
      const startNow = !conflict && !live && r.job === lead.id;
      return { ...r, startNow, joinThread: !conflict ? live?.thread_id : undefined,
        waitFor: conflict || (startNow ? undefined : 'share worker with job ' + lead.id),
        use: route?.use && { ...route.use, projectId: machines.get(route.use.environmentId)?.projects.get(r.repo.toLowerCase())?.projectId } };
    });
  }
  function brief(job, supervisor) {
    const { row, issue: i, ai } = issueOf(job);
    return workerPrompt({ issue: i, repo: row.repo, base: i.base, note: job.note, answerNeeded: ai?.achievable === 'answer_first' ? ai.needs_from_owner : '',
      supervisor: supervisor && { ...supervisor, job: job.id } });
  }
  function registerThread(job, { thread, env, model, why, joined }) {
    // The orchestrator reports account/model.
    const [account, name] = model?.includes('/') ? model.split(/\/(.*)/) : [job.pick?.account, model];
    if (name && banned(name)) throw new Error(`${name} is never to be used. Move that thread to the suggested model, then register it again.`);
    if (job.requested?.model && name && (job.requested.model !== name || job.requested.account !== account))
      throw new Error("The owner chose another model");
    const required = requiredEnv(job);
    if (required && env && required !== env) throw new Error('The owner chose another machine');
    const where = env || required || job.pick?.env || machines.localId;
    const problem = platformProblem(machines.get(where)?.os, issueOf(job).needsOs);
    if (problem) throw new Error(problem);
    // A replacement for a job with no recorded suggestion is compared with the machine it left.
    const suggested = joined ? { env: where } : job.suggested ?? (job.thread_id ? { env: job.pick?.env ?? machines.localId } : null);
    const moved = suggested && suggested.env !== where;
    const reason = String(why ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    update(job.id, { state: 'running', detail: null, thread_id: thread, started_at: job.started_at ?? Date.now(), link: machines.threadUrl(where, thread),
      suggested: suggested && placed(suggested.env),
      override_reason: moved ? reason || (job.pick?.env === where ? job.override_reason : null) : null,
      ...(thread === job.thread_id ? {} : { worker_status: null, worker_snapshot: null, worker_run: null, worker_changed: Date.now() }),
      pick: JSON.stringify({ ...job.pick, requiredEnv: required ?? null, env: where, label: machines.get(where)?.label, ...(name ? { account, model: name, effort: job.requested?.effort } : {}) }) });
    if (!moved || get(job.id).override_reason) return null;
    const label = (e) => machines.get(e)?.label ?? e;
    return `Registered on ${label(where)}, not the suggested ${label(suggested.env)}. Run started again with --why "short reason" so the owner can see why.`;
  }
  async function confirmDone(job, current = () => true) {
    const { row } = issueOf(job);
    if (await issueState(row.repo, row.number) !== 'closed') throw new Error('GitHub still shows this issue as open. Close it with evidence, or ask the owner.');
    if (!current()) throw new Error("Job changed during verification");
    db.prepare('UPDATE issues SET open = 0 WHERE id = ?').run(issueOf(job).row.id);
    update(job.id, { state: 'done', detail: job.state === 'needs_you' ? null : job.detail, ended_at: Date.now() });
  }

  // A restart mid-launch leaves the outcome unknown; ask rather than risk a second thread.
  db.prepare("UPDATE jobs SET state = 'needs_you', detail = 'Interrupted while starting. Check T3 for a thread before retrying.' WHERE state = 'starting'").run();
  return { all, live, ofRun, liveOrEndedSince, get, notifyWithdrawal, set: update, startWorker, hold, newBatch, roomNow, anyRoom, roomOn, suggest, plan, approve, pump, supervise, act, answer, issue, describe, describeGroup, brief, registerThread, refreshSharedWorker, confirmDone };
}
