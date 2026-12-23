import { run } from './run.js';
import { getSettings } from './db.js';
import { workerPrompt, readMarker, NUDGE } from './prompt.js';
import { route, resolvePick } from './routing.js';
import { issueState } from './github.js';

const ACTIVE = new Set(['running', 'queued', 'starting', 'preparing']);
const BUSY = ['starting', 'running', 'waiting']; // states that hold a slot
const NUDGE_AFTER = 5 * 60_000;
const WAITING_NUDGE_AFTER = 45 * 60_000;
const MAX_NUDGES = 3;
export const UNDO_MS = 10_000; // an approval can be withdrawn this long before its thread starts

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

export function createJobs({ db, onChange }) {
  const all = () => db.prepare('SELECT * FROM jobs ORDER BY id DESC').all().map((j) => ({ ...j, pick: j.pick && JSON.parse(j.pick), auto: Boolean(j.auto) }));
  const get = (id) => all().find((j) => j.id === id);
  const update = (id, patch) => {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
    onChange();
  };
  const issueOf = (job) => {
    const row = db.prepare('SELECT * FROM issues WHERE id = ?').get(job.issue_id);
    return { row, issue: JSON.parse(row.data), ai: row.ai && JSON.parse(row.ai) };
  };

  async function approve(issueId, { pick, note }) {
    if (pick) await resolvePick(pick);
    db.prepare('INSERT INTO jobs (issue_id, state, pick, auto, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(issueId, 'queued', pick ? JSON.stringify(pick) : null, pick ? 0 : 1, note ?? '', Date.now());
    db.prepare('UPDATE issues SET later = 0 WHERE id = ?').run(issueId);
    onChange();
  }

  async function launch(job, project) {
    const { row, issue, ai } = issueOf(job);
    let pick = job.pick;
    try {
      if (await issueState(row.repo, row.number) === 'closed') return update(job.id, { state: 'done', detail: 'Already closed', ended_at: Date.now() });
      if (job.auto) { // score again now: quotas may have moved while this queued
        const best = (await route(ai?.c ?? 6, ai?.complexity?.stakes)).ranked[0];
        if (!best) throw new Error('No account has quota left for this');
        pick = { account: best.account, model: best.model, effort: best.effort };
        update(job.id, { pick: JSON.stringify(pick) });
      }
      const flags = await resolvePick(pick);
      await run('git', ['-C', project.root, 'fetch', 'origin', issue.base], { timeout: 120_000 });
      const slug = issue.title.toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-$/, '');
      const prompt = workerPrompt({ issue, repo: row.repo, base: issue.base, note: job.note, answerNeeded: ai?.achievable === 'answer_first' ? ai.needs_from_owner : '' });
      const out = await run('t3', ['thread', 'start', project.projectId, '-', '--title', `${project.title} #${row.number}: ${issue.title}`.slice(0, 120),
        ...flags, '--worktree', `origin/${issue.base}`, '--branch', `issue-${row.number}-${slug}-t${job.id}`, '--json'], { input: prompt, timeout: 180_000 });
      const started = JSON.parse(out);
      const threadId = started.threadId ?? started.thread?.threadId ?? started.id;
      if (!threadId) throw new Error(`T3 started a thread but gave no id: ${out.slice(0, 200)}`);
      update(job.id, { state: 'running', thread_id: threadId, link: started.link ?? started.thread?.link ?? null, started_at: Date.now(), detail: null });
    } catch (e) {
      // Never retried on its own: a timed-out start may still have made a thread.
      update(job.id, { state: 'needs_you', detail: `Could not start: ${e.message.slice(0, 400)}` });
    }
  }

  function pump(projects) {
    const s = getSettings(db);
    if (s.paused) return;
    const jobs = all().reverse();
    const busy = jobs.filter((j) => BUSY.includes(j.state));
    const repoOf = (j) => j.issue_id.split('#')[0];
    for (const job of jobs.filter((j) => j.state === 'queued' && Date.now() - j.created_at >= UNDO_MS)) {
      if (busy.length >= s.maxRunning) return;
      if (busy.filter((j) => repoOf(j) === repoOf(job)).length >= s.maxPerRepo) continue;
      const project = projects.get(repoOf(job).toLowerCase());
      if (!project) { update(job.id, { state: 'needs_you', detail: 'No T3 project for this repo' }); continue; }
      busy.push(job);
      update(job.id, { state: 'starting', detail: null });
      void launch(job, project);
    }
  }

  async function check(job) {
    const { row } = issueOf(job);
    const { thread, messages } = JSON.parse(await run('t3', ['thread', 'show', job.thread_id, '--messages', '3', '--json']));
    const closed = await issueState(row.repo, row.number) === 'closed';
    const last = messages.filter((m) => m.role === 'assistant').at(-1);
    const next = nextState({ job, thread, closed, marker: readMarker(last?.text), now: Date.now() });
    if (next.nudge) await run('t3', ['thread', 'send', job.thread_id, '-'], { input: NUDGE });
    const patch = { state: next.state, detail: next.detail ?? null, link: thread.link ?? job.link };
    if ('idle_since' in next) patch.idle_since = next.idle_since;
    if (next.nudge) patch.nudges = job.nudges + 1;
    if (next.state === 'done') patch.ended_at = Date.now();
    if (Object.keys(patch).some((k) => (patch[k] ?? null) !== (job[k] ?? null))) update(job.id, patch);
  }

  /** needs_you is polled too, so replying inside T3 moves the job on by itself. */
  async function supervise() {
    const live = all().filter((j) => j.thread_id && ['running', 'waiting', 'needs_you'].includes(j.state));
    for (let i = 0; i < live.length; i += 4) {
      await Promise.all(live.slice(i, i + 4).map((j) => check(j).catch((e) => console.warn(`job ${j.id}:`, e.message))));
    }
  }

  async function act(id, action, message) {
    const job = get(id);
    if (!job) throw new Error('No such job');
    if (action === 'cancel') {
      if (job.state !== 'queued' && !(job.state === 'needs_you')) throw new Error('Stop a running thread from T3 itself');
      return update(id, { state: 'cancelled', ended_at: Date.now() });
    }
    if (action === 'retry') {
      if (job.state !== 'needs_you' || job.thread_id) throw new Error('Only a job that never started can be retried');
      return update(id, { state: 'queued', detail: null, ...(job.auto ? { pick: null } : {}) });
    }
    if (action === 'send') {
      if (!job.thread_id) throw new Error('This job has no thread yet');
      await run('t3', ['thread', 'send', job.thread_id, '-'], { input: message?.trim() || NUDGE });
      return update(id, { state: 'running', nudges: 0, idle_since: null, detail: null });
    }
    throw new Error('Unknown action');
  }

  // A restart mid-launch leaves the outcome unknown; ask rather than risk a second thread.
  db.prepare("UPDATE jobs SET state = 'needs_you', detail = 'Interrupted while starting. Check T3 for a thread before retrying.' WHERE state = 'starting'").run();
  return { all, approve, pump, supervise, act };
}
