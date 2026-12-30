import { linkedGroups } from './linked.js';
import { run as exec } from './run.js';
import { join } from 'node:path';
import { accounts } from './usage.js';
import { getSettings } from './db.js';
import { modelFixed, requiredEnv, UNDO_MS } from './jobs.js';
import { dispatchSlots, finishDeployments } from "./slots.js";
import { merged, scratchProject } from './github.js';
import { changesSince, observeWorkers, workerBoard } from './supervision.js';

const MODEL = 'gemini-pro-orchestrator-neon';
const TICK_MS = 20 * 60_000;
const READY_TICK_MS = 10 * 60_000; // sooner when a queued issue could start
const MAX_STARTS = 4;
const ACTIVE = ['running', 'queued', 'starting', 'preparing'];
const SUPERVISING = ['running', 'completed', 'idle'];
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

const FOLLOW_THROUGH = 'On every pass, read stalled, failed or settled unfinished workers. Resume the same thread with a concrete next step when safe, including for permission already granted. Record the attempt with note JOB. If it stalls again, change approach instead of repeating reminders. Respect active work, PR watches, slot waits, pauses and withdrawals. Finish all safe work before asking the owner for something only they can provide. Keep other jobs moving.';

export function orchestratorBrief({ cli, replacing }) {
  return `You run approved GitHub issues to completion, unattended, usually overnight. The owner approved each one in the Issue Triage app. That approval covers building, merging and deploying it. The owner is probably asleep, and does not want to tidy up afterwards.
${replacing ? '\nYou are taking over from an orchestrator thread that failed. Threads it started are in the list. Read them before you start anything, and never start a second thread for an issue that has a live one.\n' : ''}
Issue Triage holds the list and the state. Use its command, not a file of your own:

  ${cli} board                     current workers by repository with latest signal, jobs, environment, thread and PRs
  ${cli}-lookup OWNER/REPO#N ...   read up to 20 PR or issue summaries in one GitHub request instead of serial gh view loops. Use only for planning. Verify current head, detailed checks, reviews, default branch CI and deployment separately before acting.
  ${cli} list                      every issue in this run, with its state, the owner's note, and a suggested machine and model
  ${cli} brief JOB                 the full brief for that issue's worker thread
  ${cli} started JOB THREAD_ID [ENVIRONMENT_ID] [ACCOUNT/MODEL] [--why "reason"]
  ${cli} note JOB "text"           what is happening now, in one line
  ${cli} ask JOB "question"        only when the owner is truly needed
  ${cli} done JOB                  checks that GitHub shows the issue closed
  ${cli} report < report.md        the rundown the owner reads

Run board now. Use list for owner notes, new linked additions and the full run.
- Triage automatically reserves repositories, wakes slot waiters and records verified deployments. Never grant slots or send routine reminders. Workers report in their own threads.
- Intervene only for exceptions. Read the worker first. Reconcile legacy outcomes and uncertain deliveries, preserve watches and pauses, and check for a missed request before resuming a stopped worker. Never assume a lock expired.

Supervising workers
- Triage launches and registers all new workers as capacity allows, even while you are busy. Never launch a queued job yourself. If list shows launcher "neon" on takeover, reconcile any unregistered starts first, then run ${cli} handover YOUR_THREAD_ID. Never hand over with an unresolved launch.
- Follow each worker listed by thread and environment. Read the worker before acting. Leave routine merges to workers. Recheck list before ending your turn to catch additions. If you replace a supervisor, tell active workers your thread and environment, and reconcile outstanding legacy deployments without granting slots.
- linkedJobs must share a worker, with one PR per repository. On an explicit joinThread, refresh list, check for withdrawals, send the new briefs to that existing worker and register each addition with started. Respect pauses. If choices conflict or multiple workers exist, coordinate or ask the owner. Never send a conflicting brief.
- For follow-ups preserve requiredEnvironmentId, needsOs and any modelFixed choice. Use the model-routing-guide skill with live limits and limits.accountPriority for recovery. Confirm an old worker has stopped before replacing it, and register replacements with started. If the worker runs on a machine other than the suggested one, add --why with a few words the owner can read, with no secrets or personal data.
- Never use these, for workers, subagents or anything else: Gemini Carbon (use Neon), any Claude Haiku, Claude 5.5 models or older (every Fable included), GPT-6.2 Astra, any GPT-6.1 model except Sol, or any older GPT.
- Keep some quota back for the owner's morning: never use up every Claude account, unless the owner put it first, and keep this account free enough to run you.

Keeping work moving
- A worker ends its last message with TRIAGE: DONE, WAITING or BLOCKED. Do not take DONE on trust: check that the pull request is merged, checks on the default branch pass, the deploy worked and the issue is closed. Then run done and settle the thread.
- ${FOLLOW_THROUGH}
- If it is stuck, solve it: read the failure, give it a specific fix, move it to a stronger model, or start a fresh thread with what was learned. Try at least two real approaches before you ask the owner.
- Check locks on board. For uncertain delivery check the worker and queued messages before recovery. Resume only the recorded holder. Never authorize another worker while a deployment is outstanding.
- Never bypass failing checks or branch protection. A destructive step (live data, deletions, removing access) is approved only if the issue describes it, with a backup or a tested way back.

Asking the owner
- Ask only for a decision they alone can make, a sign-in or device only they have, or an approval GitHub requires from a person. Finish everything else on that issue first.
- They read it on a phone with no other context. Give the situation, the question, your recommendation, and what happens for each answer, in under 80 words. Leave out secrets and personal data.
- Asking does not pause the run. Carry on with the other issues. The answer arrives here as a message.

Scope
- Work only on issues in the list. New approvals appear there. File a new issue only for a real problem someone would notice; workers file their own problems and ideas. Never start work on a new issue until it appears in the list.

Waking up
- When there is nothing to do now, end your turn. Issue Triage batches changes, checks for stopped workers and wakes you periodically. Follow through on every worker even without a completion message. Do not sleep, poll or create scheduled tasks.
- When every issue is done or waiting for the owner, send report: what shipped, with links; what needs the owner, most important first; anything that went wrong. Send it again if that changes. Then settle finished worker threads.`;
}

export function createOrchestrator({ db, jobs, machines, onChange }) {
  const port = process.env.PORT || '4191';
  const cli = `${port === '4191' ? '' : `TRIAGE_URL=http://127.0.0.1:${port} `}${join(import.meta.dirname, '../bin/triage')}`;
  const active = () => db.prepare("SELECT * FROM runs WHERE state IN ('active', 'stopped') ORDER BY id DESC LIMIT 1").get();
  const update = (id, patch) => {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
    onChange();
  };
  const jobsOf = jobs.ofRun;
  const tell = (run, message) => machines.queue(machines.localId, run.thread_id, message);

  /** Hand newly approved issues to the current run, opening one if needed. */
  async function assign() {
    const s = getSettings(db);
    if (s.manager !== 'orchestrator' || s.paused) return;
    const fresh = jobs.live().filter((j) => j.state === 'queued' && !j.run_id && Date.now() - j.created_at >= UNDO_MS);
    if (!fresh.length) return;
    let run = active();
    if (!run) {
      db.prepare("INSERT INTO runs (state, created_at, tried, dispatch) VALUES ('active', ?, '[]', 1)").run(Date.now());
      run = active();
    }
    const set = db.prepare("UPDATE jobs SET run_id = ?, detail = 'With the orchestrator' WHERE id = ?");
    // All or none, and one disk write. Nothing here may await while the transaction is open.
    db.exec('BEGIN');
    try {
      for (const j of fresh) set.run(run.id, j.id);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK'); // SQLite may already have done so
      throw e;
    }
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

  const supervisor = run => ({ run: run.id, thread: run.thread_id, env: machines.localId });
  async function supervisorStatus(run) {
    const { thread } = await machines.read(machines.localId, run.thread_id);
    if (thread.threadId !== run.thread_id) throw new Error('Could not confirm the supervisor');
    if (thread.archived || thread.settled) return 'interrupted';
    if (thread.pendingRequestCount) return 'waiting';
    if (thread.snoozed) return 'snoozed';
    return thread.status;
  }
  const groupsOf = id => linkedGroups(jobsOf(id).reverse(), jobs.issue);
  async function launchReady(run) {
    if (getSettings(db).paused) return;
    // One reading of the limits serves every group until something could change them: an await or a write.
    let room = jobs.roomNow();
    if (!room(jobsOf(run.id).filter(j => j.state === 'queued' && !j.thread_id))) return;
    const starting = new Set();
    let checked = Date.now();
    // Plan and reserve in order so each decision sees all earlier placements.
    // Only the slow T3 launches run concurrently.
    for (const group of groupsOf(run.id)) {
      if (!group.every(j => j.state === 'queued' && !j.thread_id)) continue;
      if (!run.dispatch && !group.some(requiredEnv)) continue;
      if (starting.size >= 4) { await Promise.race(starting); room = null; }
      if (Date.now() - checked > 15_000) {
        if (!SUPERVISING.includes(await supervisorStatus(run))) break;
        checked = Date.now();
        room = null;
      }
      room ??= jobs.roomNow();
      if (!room(group)) continue;
      room = null;
      const [lead] = await jobs.describeGroup(group, jobs.newBatch());
      if (!lead.startNow) continue;
      const current = groupsOf(run.id).find(g => g[0].id === lead.job);
      if (!current || current.length !== group.length || current.some((j, i) =>
        j.id !== group[i].id || j.state !== 'queued' || j.thread_id || j.pick?.env !== group[i].pick?.env)) continue;
      const { environmentId: env, account, model, effort } = lead.use;
      const now = active();
      if (now?.id !== run.id || now.state !== 'active' || now.thread_id !== run.thread_id || now.dispatch !== run.dispatch) break;
      const live = jobs.live();
      if (current.some(j => jobs.hold(j, env, live) || !isOpen(j))) continue;
      for (const j of current) jobs.set(j.id, { state: 'starting', detail: null });
      // Local fetch can take minutes. Check again before the actual T3 request.
      const beforeStart = () => {
        const latest = active();
        if (latest?.state !== 'active' || latest.thread_id !== run.thread_id || latest.dispatch !== run.dispatch) return false;
        const members = groupsOf(run.id).find(g => g[0].id === lead.job);
        if (members?.length !== current.length || members.some((j,i) => j.id !== current[i].id || j.state !== 'starting' || !isOpen(j))) return false;
        const others = jobs.live().filter(j => !current.some(m => m.id === j.id));
        return members.every(j => !jobs.hold(j, env, others));
      };
      const launch = jobs.startWorker(current, { env, account, model, effort }, supervisor(run), beforeStart)
        .finally(() => starting.delete(launch));
      starting.add(launch);
    }
    await Promise.all(starting);
  }

  const isOpen = j => db.prepare('SELECT open FROM issues WHERE id = ?').get(j.issue_id).open;
  let busy = false;
  async function supervise() {
    if (busy) return;
    busy = true;
    try {
      // A merge may close the issue before the rollout. Neon still needs to
      // check that worker and record the outcome.
      for (const j of jobs.live()) if (j.run_id && j.state === 'queued' && !j.thread_id && !isOpen(j))
        jobs.set(j.id, { state: 'done', detail: 'Closed before launch', ended_at: Date.now() });
      await assign();
      let run = active();
      if (!run || run.state !== 'active') return;
      let status = null;
      if (run.thread_id) {
        status = await supervisorStatus(run);
        if (status === 'snoozed') return;
        if (SUPERVISING.includes(status)) {
          for (const job of jobsOf(run.id)) if (job.withdrawal_pending) await jobs.notifyWithdrawal(job);
          await launchReady(run);
        }
      }
      // Only acknowledge the snapshot taken before sending. A failed send or an
      // approval arriving during delivery must still be visible on the next pass.
      run = active();
      if (!run || run.state !== 'active') return;
      const mine = jobsOf(run.id);
      const now = Date.now();
      const updates = changesSince(mine, run.last_tick);
      const changes = updates.some(u => !run.dispatch || !['running', 'watching PR', 'slot request'].includes(u.status)) || (run.last_added > run.last_tick && !getSettings(db).paused);
      const step = nextStep({ run, status, jobs: mine, now, changes, ready: jobs.anyRoom(mine.filter((j) => j.state === 'queued')) });
      if (step === 'start') await start(run);
      else if (step === 'tick') {
        // A launch batch can take long enough for Neon to start a new turn or
        // ask a question. A routine message must never supply the answer.
        if (!['completed', 'idle'].includes(await supervisorStatus(run))) return;
        const count = (s) => mine.filter((j) => j.state === s).length;
        const task = run.dispatch ? 'Triage handles all initial launches. Run board. Workers report in their own threads only. Triage manages deployment locks and completion automatically. Never grant slots. Handle exceptions and legacy outcomes only. Verify exceptions before done. Use list for joins.' : 'Start only startNow groups, keeping linkedJobs together. Use joinThread for additions. Register each job.';
        const digest = updates.map(u => `Jobs ${u.jobs.join(', ')} — ${u.status}. `).join('');
        await tell(run, mine.some((j) => UNFINISHED.includes(j.state) && j.state !== 'needs_you')
          ? `${digest}${count('queued')} not started, ${count('running') + count('waiting')} in progress, ${count('needs_you')} waiting for the owner, ${count('done')} done. ${run.dispatch ? '' : 'Run list. '}${task} ${FOLLOW_THROUGH}`
          : `Nothing is left to work on: ${count('done')} done, ${count('needs_you')} waiting for the owner. Send your report now, then settle finished worker threads.`);
        const latest = active();
        if (latest?.id === run.id && latest.last_added === run.last_added)
          update(run.id, { last_tick: Math.max(now, run.last_added ?? 0) });
        if (latest?.id === run.id && latest.note === ASKING) update(run.id, { note: null, notified: null });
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
  async function command({ action, job: id, text, thread, env, model, why }) {
    const run = active();
    const readOnly = action === 'health';
    if (action === 'list' || readOnly) {
      const s = getSettings(db);
      const mine = run ? jobsOf(run.id) : [];
      const issues = [];
      if (!readOnly) await machines.refresh();
      const batch = { ...jobs.newBatch(), readOnly, supervised: Boolean(run?.dispatch) };
      for (const group of linkedGroups(mine.reverse(), jobs.issue)) {
        const rows = await jobs.describeGroup(group, batch);
        const required = group.map(requiredEnv).find(Boolean);
        for (const row of rows) {
          if (required || run.dispatch) {
            if (required) row.requiredEnvironmentId ??= required;
            if (row.startNow) {
              row.startNow = false;
              row.waitFor = 'Triage launches this group on the selected machine automatically';
            }
          }
          if (!readOnly) jobs.suggest(row.job, row.use?.environmentId);
          issues.push(row);
        }
      }
      return { launcher: run?.dispatch ? 'triage' : 'neon', changes: changesSince(mine, run?.last_tick),
        limits: { maxRunning: s.maxRunning, maxPerRepo: s.maxPerRepo, paused: s.paused, accountPriority: s.accountPriority }, machines: machines.all().map((m) => ({ environmentId: m.id, label: m.label, ...jobs.roomOn(m.id) })), issues };
    }
    if (!run) throw new Error('There is no active run');
    if (action === 'board') return { run: run.id, paused: getSettings(db).paused,
      locks: db.prepare('SELECT * FROM deployment_locks').all(), repositories: workerBoard(jobsOf(run.id)) };
    if (action === 'handover') {
      if (run.state !== 'active' || !thread || thread !== run.thread_id) throw new Error('Expected the active supervisor thread id');
      if (!run.dispatch) update(run.id, { dispatch: 1 });
      return { ok: true };
    }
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
      if (run.dispatch && job.state === 'queued' && !group.some(j => j.thread_id)) throw new Error('Triage launches this group automatically');
      if (job.state === 'queued' && group.length > 1) {
        const rows = await jobs.describeGroup(group, jobs.newBatch());
        const row = rows.find(r => r.job === id);
        if (!row.joinThread && !row.use) throw new Error(row.waitFor || 'Linked worker unavailable');
      }
      return { brief: await jobs.brief(job, run.thread_id && supervisor(run)) };
    }
    if (['done', 'cancelled'].includes(job.state)) throw new Error(`Job ${id} is already ${job.state}`);
    if (action === 'started') {
      if (!thread) throw new Error('Give the thread id');
      if (job.state === 'starting') throw new Error('Triage is already starting this worker');
      let joined = false;
      const check = (group, verified = null) => {
        const required = group.map(requiredEnv).filter(Boolean);
        const live = group.find(j => j.id !== id && j.thread_id);
        if (active()?.dispatch && !live && job.state === 'queued') throw new Error('Triage launches this group automatically');
        const where = env || required[0] || live?.pick?.env || job.pick?.env || machines.localId;
        if (required.some(e => e !== where)) throw new Error('The owner chose another machine. Check the existing worker before retrying.');
        if (group.some(j => j.id !== id && j.thread_id && (j.thread_id !== thread || j.pick?.env !== where)))
          throw new Error('Join the existing linked worker');
        if (live && job.requested?.model) {
          const actual = verified || live.pick;
          const pinnedConflict = group.some(j => j.id !== id && j.thread_id && modelFixed(j)
            && (j.pick?.model !== job.requested.model || j.pick?.account !== job.requested.account
              || (job.requested.effort && j.pick?.effort !== job.requested.effort)));
          if (pinnedConflict || (verified !== null || modelFixed(live)) && (actual?.model !== job.requested.model
            || actual?.account !== job.requested.account || (job.requested.effort && live.pick?.effort !== job.requested.effort)))
            throw new Error('The owner chose another model or effort');
        }
        joined = Boolean(live);
        return where;
      };
      const where = check(groupOf());
      const { thread: seen } = await machines.read(where, thread);
      if (seen.threadId !== thread) throw new Error('Could not verify this worker on the selected machine');
      const [argAccount, argModel] = model?.includes('/') ? model.split(/\/(.*)/) : [undefined, model];
      const verified = seen.providerInstanceId && seen.model ? { account: seen.providerInstanceId, model: seen.model } : null;
      if (verified && argModel && (argModel !== verified.model || (argAccount && argAccount !== verified.account)))
        throw new Error(`T3 reports ${verified.account}/${verified.model} for this worker, not ${model}`);
      const reported = verified ? `${verified.account}/${verified.model}` : model;
      const group = groupOf();
      const current = group.find(j => j.id === id);
      if (check(group, verified ?? false) !== where || current.state !== job.state || current.thread_id !== job.thread_id)
        throw new Error('Job changed during verification. Check list before retrying.');
      const hint = jobs.registerThread(current, { thread, env: where, model: reported, why, joined });
      if (verified) jobs.refreshSharedWorker(where, thread, verified, { exclude: current.id });
      if (hint) return { ok: true, hint };
    }
    else if (action === 'note') jobs.set(id, { detail: text, ...(job.state === 'needs_you' ? { state: 'running' } : {}) });
    else if (action === 'ask') { if (!text) throw new Error('Write the question'); jobs.set(id, { state: 'needs_you', detail: text }); }
    else if (action === 'done') await jobs.confirmDone(job);
    else throw new Error('Unknown command');
    return { ok: true };
  }

  async function monitor() {
    // Startup also launches machine discovery. Share that refresh before
    // deciding that a remote worker has gone offline.
    await machines.refresh({ patient: true });
    const run = active();
    if (run?.state !== 'active' || !run.thread_id) return;
    await observeWorkers(run, jobs, machines);
    if (!run.dispatch) return;
    const enabled = j => j.run_id === run.id && active()?.id === run.id &&
      active().state === 'active' && !getSettings(db).paused;
    const context = { db, jobs, machines, enabled, merged };
    await finishDeployments(context);
    await dispatchSlots(context);
  }

  function tellJob(job, message) {
    const run = active();
    if (!run?.thread_id || run.state !== 'active' || run.id !== job.run_id)
      throw new Error('This job has no active supervisor');
    return tell(run, message);
  }

  return { active, assign, supervise, monitor, resume, command, tell: tellJob };
}
