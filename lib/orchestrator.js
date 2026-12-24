import { linkedGroups } from './linked.js';
import { run as exec } from './run.js';
import { join } from 'node:path';
import { accounts } from './usage.js';
import { getSettings } from './db.js';
import { requiredEnv, UNDO_MS } from './jobs.js';
import { scratchProject } from './github.js';

const MODEL = 'gemini-pro-orchestrator-neon';
const TICK_MS = 20 * 60_000;
const READY_TICK_MS = 10 * 60_000; // sooner when a queued issue could start
const MAX_STARTS = 4;
const ACTIVE = ['running', 'queued', 'starting', 'preparing'];
export const UNFINISHED = ['starting', 'queued', 'running', 'waiting', 'needs_you'];

/** What the app should do about its orchestrator right now. Pure, so the rules can be tested. */
export function nextStep({ run, status, jobs, now, ready = false, changes = false }) {
  const open = jobs.filter((j) => UNFINISHED.includes(j.state));
  if (!run.thread_id && !open.length) return 'finish';
  if (!run.thread_id) return run.starts >= MAX_STARTS ? 'give_up' : 'start';
  if (status === 'failed') return run.starts >= MAX_STARTS ? 'give_up' : 'start';
  if (['interrupted', 'cancelled', 'rolled_back'].includes(status)) return 'stopped'; // the owner did that; do not fight it
  if (ACTIVE.includes(status)) return 'wait';
  if (status === 'waiting') return 'asking';
  if (open.length && changes) return 'tick';
  if (!open.length) {
    const ended = Math.max(0, ...jobs.map((j) => j.ended_at ?? 0));
    if (run.report_at > (run.last_added ?? 0) || now - ended > 60 * 60_000) return 'finish'; // an hour is long enough to wait for a report
    return now - run.last_tick >= 5 * 60_000 ? 'tick' : 'wait';
  }
  if (open.every((j) => j.state === 'needs_you')) return run.report_at ? 'wait' : now - run.last_tick >= TICK_MS ? 'tick' : 'wait';
  return now - run.last_tick >= (ready ? READY_TICK_MS : TICK_MS) ? 'tick' : 'wait';
}

/** The Antigravity account with most room, avoiding any that already failed in this run. */
export function pickAccount(accs, tried = []) {
  const used = (a) => Math.max(a.sessionUsedPct ?? 50, a.weeklyUsedPct ?? 50);
  const able = accs.filter((a) => a.driver === 'antigravity' && a.models.some((m) => m.id === MODEL) && !a.limitReached && used(a) < 90);
  const fresh = able.filter((a) => !tried.includes(a.id));
  return (fresh.length ? fresh : able).sort((a, b) => used(a) - used(b))[0] ?? null;
}

export function orchestratorBrief({ cli, replacing }) {
  return `You run approved GitHub issues to completion, unattended, usually overnight. The owner approved each one in the Issue Triage app. That approval covers building, merging and deploying it. The owner is probably asleep, and does not want to tidy up afterwards.
${replacing ? '\nYou are taking over from an orchestrator thread that failed. Threads it started are in the list. Read them before you start anything, and never start a second thread for an issue that has a live one.\n' : ''}
Issue Triage holds the list and the state. Use its command, not a file of your own:

  ${cli} list                      every issue in this run, with its state, the owner's note, and a suggested machine and model
  ${cli} brief JOB                 the full brief for that issue's worker thread
  ${cli} started JOB THREAD_ID [ENVIRONMENT_ID] [ACCOUNT/MODEL]
  ${cli} note JOB "text"           what is happening now, in one line
  ${cli} ask JOB "question"        only when the owner is truly needed
  ${cli} done JOB                  checks that GitHub shows the issue closed
  ${cli} report < report.md        the rundown the owner reads

Run list now, then work like this.

Starting work
- One worker thread per linkedJobs group or standalone issue, in the right project. Use t3_thread_launch with the brief as the message, a worktree from the default branch, full access and notifyOnCompletion. Run started straight away.
- linkedJobs lists job IDs that must share one worker, even across files. Only the lead can startNow. Fetch every queued member's brief and send them together. Tell the worker to apply the steps to each approved issue, with one worktree and one PR per repository closing every included issue there. Register the same thread with started for each job, then verify and mark done individually.
- Refresh list before fetching briefs and again before sending. Never infer a join from linkedJobs alone. If joinThread is missing for a live group or a pin conflicts, hold the addition and ask the owner. Never send a conflicting brief.
- For joinThread, send the new briefs to that existing worker and register each addition there without launching. Respect pauses. If choices conflict or multiple workers already exist, coordinate them or ask the owner, never launch competing threads. Always respect needsOs, including on retries. Recheck list before launch and exclude withdrawn jobs.
- Use the machine and model in the list. Triage starts machine-pinned groups itself. Never launch those queued jobs. For follow-ups and replacements always use requiredEnvironmentId and pass it explicitly to T3 and started. Preserve the model when modelFixed is true. Otherwise use the suggestion, which already follows the model-routing-guide skill with live limits, promotions, work already given out and any accounts the owner put first (limits.accountPriority). Run list again just before each batch, as suggestions change. Only move away from it for a reason, such as a failed attempt, and then use the skill's score.py (~/.agents/skills/model-routing-guide/).
- Never use these, for workers, subagents or anything else: Gemini Carbon (use Neon), any Claude Haiku, Claude 5.5 models or older (every Fable included), GPT-6.2 Astra, any GPT-6.1 model except Sol, or any older GPT.
- Start only issues where "startNow" is true, on the machine given. The app has already checked every limit, and each machine's free memory, processor and disk. "waitFor" says why the others must wait. Machines take new agents in steps of a few, so run list again on each wake-up and start whatever has become ready.
- Keep some quota back for the owner's morning: never use up every Claude account, unless the owner put it first, and keep this account free enough to run you.

Keeping work moving
- A worker ends its last message with TRIAGE: DONE, WAITING or BLOCKED. Do not take DONE on trust: check that the pull request is merged, checks on the default branch pass, the deploy worked and the issue is closed. Then run done and settle the thread.
- If a worker stopped early, asked for permission it already has, or left a green pull request unmerged, tell it exactly what to do next.
- If it is stuck, solve it: read the failure, give it a specific fix, move it to a stronger model, or start a fresh thread with what was learned. Try at least two real approaches before you ask the owner.
- Merge one pull request at a time in each repo, and check the deploy before the next.
- Never bypass failing checks or branch protection. A destructive step (live data, deletions, removing access) is approved only if the issue describes it, with a backup or a tested way back.

Asking the owner
- Ask only for a decision they alone can make, a sign-in or device only they have, or an approval GitHub requires from a person. Finish everything else on that issue first.
- They read it on a phone with no other context. Give the situation, the question, your recommendation, and what happens for each answer, in under 80 words. Leave out secrets and personal data.
- Asking does not pause the run. Carry on with the other issues. The answer arrives here as a message.

Scope
- Work only on issues in the list. New approvals appear there. File a new issue only for a real problem someone would notice; workers file their own problems and ideas. Never start work on a new issue until it appears in the list.

Waking up
- When there is nothing to do now, end your turn. T3 wakes you when a worker ends or a watched pull request changes, and Issue Triage wakes you every 20 minutes. Do not sleep, poll or create scheduled tasks.
- When every issue is done or waiting for the owner, send report: what shipped, with links; what needs the owner, most important first; anything that went wrong. Send it again if that changes. Then settle finished worker threads.`;
}

export function createOrchestrator({ db, jobs, machines, onChange }) {
  const port = process.env.PORT || '4190';
  const cli = `${port === '4190' ? '' : `TRIAGE_URL=http://127.0.0.1:${port} `}${join(import.meta.dirname, '../bin/triage')}`;
  const active = () => db.prepare("SELECT * FROM runs WHERE state IN ('active', 'stopped') ORDER BY id DESC LIMIT 1").get();
  const update = (id, patch) => {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
    onChange();
  };
  const jobsOf = (id) => jobs.all().filter((j) => j.run_id === id);
  const tell = (run, message) => machines.send(machines.localId, run.thread_id, message);

  /** Hand newly approved issues to the current run, opening one if needed. */
  async function assign() {
    const s = getSettings(db);
    if (s.manager !== 'orchestrator' || s.paused) return;
    const fresh = jobs.all().filter((j) => j.state === 'queued' && !j.run_id && Date.now() - j.created_at >= UNDO_MS);
    if (!fresh.length) return;
    let run = active();
    if (!run) {
      db.prepare("INSERT INTO runs (state, created_at, tried) VALUES ('active', ?, '[]')").run(Date.now());
      run = active();
    }
    const set = db.prepare("UPDATE jobs SET run_id = ?, detail = 'With the orchestrator' WHERE id = ?");
    for (const j of fresh) set.run(run.id, j.id);
    // One pending wake per run. The jobs themselves are the durable list, including
    // approvals made while Neon is busy or waiting for an answer.
    update(run.id, { last_added: Math.max(Date.now(), run.last_tick + 1, run.last_added + 1) });
  }

  async function start(run) {
    const tried = JSON.parse(run.tried);
    const account = pickAccount(await accounts(), tried);
    if (!account) return update(run.id, { note: 'No Antigravity account has room to run the orchestrator. Trying again shortly.' });
    // Counted before launching, so a start that times out cannot repeat without limit.
    update(run.id, { starts: run.starts + 1, tried: JSON.stringify([...tried, account.id]), last_tick: Date.now(), note: `Starting on ${account.label}` });
    const out = JSON.parse(await exec('t3', ['thread', 'start', scratchProject(), '-', '--title', `Issue run ${run.id}: orchestrator`, '--provider', account.id, '--model', MODEL, '--json'],
      { input: orchestratorBrief({ cli, replacing: Boolean(run.thread_id) }), timeout: 180_000 }));
    update(run.id, { thread_id: out.threadId, note: `Neon Orchestrator on ${account.label}` });
  }

  // Do not ask a model to choose the destination when the owner already chose it.
  const groupsOf = id => linkedGroups(jobsOf(id).reverse(), jobs.issue);
  async function launchPinned(run) {
    if (getSettings(db).paused) return;
    for (const group of groupsOf(run.id)) {
      if (!group.some(requiredEnv) || !group.every(j => j.state === 'queued' && !j.thread_id)) continue;
      const [lead] = await jobs.describeGroup(group, jobs.newBatch());
      if (!lead.startNow) continue;
      // Routing awaits quota scoring. Recheck withdrawals, new links and limits before reserving.
      const current = groupsOf(run.id).find(g => g[0].id === lead.job);
      if (!current || current.length !== group.length || current.some((j, i) =>
        j.id !== group[i].id || j.state !== 'queued' || j.thread_id || j.pick?.env !== group[i].pick?.env)) continue;
      const { environmentId: env, account, model, effort } = lead.use;
      const now = active();
      const all = jobs.all();
      if (now?.id !== run.id || now.state !== 'active' || current.some(j => jobs.hold(j, env, all))) continue;
      for (const j of current) jobs.set(j.id, { state: 'starting', detail: null });
      await jobs.startWorker(current, { env, account, model, effort });
    }
  }

  let busy = false;
  async function supervise() {
    if (busy) return;
    busy = true;
    try {
      // The ten-minute GitHub read already knows which issues have closed.
      for (const j of jobs.all()) if (j.run_id && UNFINISHED.includes(j.state) && !db.prepare('SELECT open FROM issues WHERE id = ?').get(j.issue_id).open) jobs.set(j.id, { state: 'done', detail: 'Issue closed', ended_at: Date.now() });
      await assign();
      let run = active();
      if (!run || run.state !== 'active') return;
      await launchPinned(run);
      let status = null;
      if (run.thread_id) {
        const { thread } = await machines.read(machines.localId, run.thread_id);
        status = thread.pendingRequestCount ? 'waiting' : thread.status;
      }
      // Only acknowledge the snapshot taken before sending. A failed send or an
      // approval arriving during delivery must still be visible on the next pass.
      run = active();
      if (!run || run.state !== 'active') return;
      const mine = jobsOf(run.id);
      const now = Date.now();
      const changes = run.last_added > run.last_tick && !getSettings(db).paused;
      const step = nextStep({ run, status, jobs: mine, now, changes, ready: jobs.anyRoom(mine.filter((j) => j.state === 'queued')) });
      if (step === 'start') await start(run);
      else if (step === 'tick') {
        const count = (s) => mine.filter((j) => j.state === s).length;
        await tell(run, mine.some((j) => UNFINISHED.includes(j.state) && j.state !== 'needs_you')
          ? `Regular check. ${count('queued')} not started, ${count('running') + count('waiting')} in progress, ${count('needs_you')} waiting for the owner, ${count('done')} done. Run list, look at every worker thread, unblock what is stuck, start what fits. Keep linkedJobs together in one thread and one PR per repo. Send all briefs and register each job. Use joinThread for later additions.`
          : `Nothing is left to work on: ${count('done')} done, ${count('needs_you')} waiting for the owner. Send your report now, then settle finished worker threads.`);
        const latest = active();
        if (latest?.id === run.id && latest.last_added === run.last_added)
          update(run.id, { last_tick: Math.max(now, run.last_added ?? 0) });
      } else if (step === 'finish') update(run.id, { state: 'done', ended_at: Date.now(), note: null });
      else if (step === 'give_up') update(run.id, { state: 'stopped', note: `The orchestrator failed ${run.starts} times. Worker threads may still be running.`, notified: 0 });
      else if (step === 'stopped') update(run.id, { state: 'stopped', note: `The orchestrator thread was ${status}.`, notified: 0 });
      else if (step === 'asking' && run.note !== ASKING) update(run.id, { note: ASKING, notified: 0 });
      else if (step === 'wait' && run.note === ASKING) update(run.id, { note: null, notified: null });
    } catch (e) { console.warn('orchestrator:', e.message); } finally { busy = false; }
  }
  const ASKING = 'The orchestrator asked a question in its own thread';

  function resume() {
    const run = active();
    if (run?.state !== 'stopped') throw new Error('No stopped run');
    update(run.id, { state: 'active', starts: 0, tried: '[]', thread_id: null, note: 'Restarting', notified: null });
  }

  /** Commands from bin/triage. */
  async function command({ action, job: id, text, thread, env, model }) {
    const run = active();
    if (action === 'list') {
      const s = getSettings(db);
      const mine = run ? jobsOf(run.id) : [];
      const issues = [];
      await machines.refresh();
      const batch = jobs.newBatch();
      for (const group of linkedGroups(mine.reverse(), jobs.issue)) {
        const rows = await jobs.describeGroup(group, batch);
        const required = group.map(requiredEnv).find(Boolean);
        for (const row of rows) {
          if (required) {
            row.requiredEnvironmentId ??= required;
            if (row.startNow) {
              row.startNow = false;
              row.waitFor = 'Triage launches this group on the selected machine automatically';
            }
          }
          issues.push(row);
        }
      }
      return { limits: { maxRunning: s.maxRunning, maxPerRepo: s.maxPerRepo, paused: s.paused, accountPriority: s.accountPriority }, machines: machines.all().map((m) => ({ environmentId: m.id, label: m.label, ...jobs.roomOn(m.id) })), issues };
    }
    if (!run) throw new Error('There is no active run');
    if (action === 'report') {
      if (!text) throw new Error('The report is empty');
      update(run.id, { report: text, report_at: Date.now(), report_sent: 0 });
      return { ok: true };
    }
    const job = jobsOf(run.id).find((j) => j.id === id);
    if (!job) throw new Error(`Job ${id} is not in this run`);
    const groupOf = () => linkedGroups(jobsOf(run.id), jobs.issue).find(g => g.some(j => j.id === id));
    if (action === 'brief') {
      const group = groupOf();
      if (job.state === 'queued' && group.length > 1) {
        const rows = await jobs.describeGroup(group, jobs.newBatch());
        const row = rows.find(r => r.job === id);
        if (!row.joinThread && !row.use) throw new Error(row.waitFor || 'Linked worker unavailable');
      }
      return { brief: await jobs.brief(job) };
    }
    if (['done', 'cancelled'].includes(job.state)) throw new Error(`Job ${id} is already ${job.state}`);
    if (action === 'started') {
      if (!thread) throw new Error('Give the thread id');
      if (job.state === 'starting') throw new Error('Triage is already starting this worker');
      const check = (group) => {
        const required = group.map(requiredEnv).filter(Boolean);
        const live = group.find(j => j.id !== id && j.thread_id);
        const where = env || required[0] || live?.pick?.env || job.pick?.env || machines.localId;
        if (required.some(e => e !== where)) throw new Error('The owner chose another machine. Check the existing worker before retrying.');
        if (live && (live.thread_id !== thread || live.pick?.env !== where)) throw new Error('Join the existing linked worker');
        if (live && job.requested?.model && (live.pick?.model !== job.requested.model ||
          live.pick?.account !== job.requested.account || (job.requested.effort && live.pick?.effort !== job.requested.effort)))
          throw new Error('The owner chose another model or effort');
        return where;
      };
      const where = check(groupOf());
      const { thread: seen } = await machines.read(where, thread);
      if (seen.threadId !== thread) throw new Error('Could not verify this worker on the selected machine');
      const group = groupOf();
      const current = group.find(j => j.id === id);
      if (check(group) !== where || current.state !== job.state || current.thread_id !== job.thread_id)
        throw new Error('Job changed during verification. Check list before retrying.');
      jobs.registerThread(current, { thread, env: where, model });
    }
    else if (action === 'note') jobs.set(id, { detail: text, ...(job.state === 'needs_you' ? { state: 'running' } : {}) });
    else if (action === 'ask') { if (!text) throw new Error('Write the question'); jobs.set(id, { state: 'needs_you', detail: text }); }
    else if (action === 'done') await jobs.confirmDone(job);
    else throw new Error('Unknown command');
    return { ok: true };
  }

  return { active, assign, supervise, resume, command, tell: (message) => { const run = active(); if (!run?.thread_id) throw new Error('The orchestrator has not started yet'); return tell(run, message); } };
}
