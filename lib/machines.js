import { workers } from './linked.js';
import { platformProblem } from './platform.js';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { run } from './run.js';
import { accounts as localAccounts } from './usage.js';
import { localProjects } from './github.js';
import { youngCiJobs, queuedCi } from './runners.js';

export const localEnvironmentId = () => readFileSync(join(process.env.T3CODE_HOME || join(os.homedir(), '.t3'), 'userdata/environment-id'), 'utf8').trim();
const EFFORT = ['effort', 'reasoningEffort', 'thought_level', 'reasoning_effort'];
const OS = { darwin: 'macos', win32: 'windows' };

/** Accounts on another machine. Its limits are not readable, so borrow this PC's for the account with the same name. */
export function remoteAccounts(providers, known) {
  return providers.filter((p) => p.canRunChildTask && p.models.length).map((p) => {
    const twin = known.find((a) => a.driver === p.driverKind && a.label === p.displayName) ?? {};
    const { sessionUsedPct, sessionResetsAt, weeklyUsedPct, weeklyResetsAt, limitReached, forecastHit } = twin;
    return {
      id: p.providerInstanceId, driver: p.driverKind, label: p.displayName || p.providerInstanceId,
      models: p.models.map((m) => { const o = m.options?.find((x) => EFFORT.includes(x.id)); return { id: m.id, name: m.label || m.id, effort: o ? { id: o.id, values: o.values, default: o.default } : null }; }),
      sessionUsedPct, sessionResetsAt, weeklyUsedPct, weeklyResetsAt, limitReached, forecastHit,
    };
  });
}

const BUSY = ['starting', 'running', 'waiting'];
const AGENT_GB = 0.75; // a typical agent with its tools and tests; idle ones use about a third of this
const CI_JOB_GB = 0.75; // held for each CI job that has just started on this PC, until its memory shows
const CI_MAX_GB = 6; // and at most this in all, so constant short jobs cannot shut agents out
const STEP = 5; // new agents per machine in each settling period
const QUICK_MS = 30_000; // for a routine status read here; generous, as a busy PC can be ten times slower than usual
const FULL_AGAIN_MS = 5 * 60_000; // between full-length tries at a thread that is not answering
const SUSPECT_MS = 2000; // how long a refresh waits for a machine that did not answer last time
const SETTLE_MS = 5 * 60_000; // how long a new agent takes to show in the memory reading
const SWAP_TIGHT = 10; // percent of swap left. Full swap is often just cold pages, so it slows starts and never stops them

/**
 * How many approved issues a machine can take now. room is what may start this minute, ceiling what it could
 * hold in all, and why explains a room of 0. The owner's limit can lower this but never raise it.
 */
export function capacity(m, { jobs = [], limit = null, now = Date.now() } = {}) {
  const mine = workers(jobs.filter((j) => j.pick?.env === m.id && BUSY.includes(j.state)));
  const fresh = mine.filter((j) => now - (j.started_at ?? now) < SETTLE_MS).length;
  const load = m.load ?? {};
  const free = load.memoryAvailableGb;
  // With swap full there is nothing to absorb a burst of installs and tests, so keep twice as much memory free.
  const swapTight = load.swapFreePercent < SWAP_TIGHT;
  const reserve = Math.max(2, (load.memoryTotalGb ?? 0) / 10) * (swapTight ? 2 : 1);
  const forCi = Math.min(CI_MAX_GB, CI_JOB_GB * Math.max(0, load.ciJobs || 0));
  const fitting = (held) => Math.max(0, Math.floor((free - reserve - held) / AGENT_GB) - fresh);
  const fits = free == null ? 2 : fitting(forCi);
  // A mildly busy processor or disk is often a short burst, so it slows new starts. Short memory, or anything worse, stops them.
  const level = (k) => load.pressure?.[k] ?? 'none';
  const strained = ['memory', 'cpu', 'io'].find((k) => !['none', ...(k === 'memory' ? [] : ['elevated'])].includes(level(k)));
  const step = level('cpu') === 'elevated' || level('io') === 'elevated' || swapTight ? 1 : STEP;
  const slow = mine.some(j => j.state === 'starting' && j.launchingAt != null && now - j.launchingAt >= 30_000);
  const why = !m.reachable ? 'not answering'
    : m.local && (m.readCiQueue?.() ?? 0) > 0 ? "waiting for queued CI jobs to start"
    : slow ? 'a launch here is not answering'
    : m.launchPausedUntil > now ? 'a launch timed out here; waiting before new starts'
    : limit != null && mine.length >= limit ? `at your limit of ${limit}`
    : load.diskFreeGb < 10 ? 'under 10 GB of disk free'
    : strained ? { memory: 'memory under pressure', cpu: 'processor overloaded', io: 'disk overloaded' }[strained]
    : load.cpuUsedPercent > 85 ? 'processor busy'
    : fits < 1 ? (forCi && fitting(0) ? 'holding memory for CI jobs that just started' : 'not enough free memory')
    : null;
  const ceiling = why ? mine.length : Math.min(mine.length + fits, limit ?? Infinity);
  const room = Math.max(0, Math.min(ceiling - mine.length, step - fresh));
  return { running: mine.length, ceiling, room, full: Boolean(why), why: why ?? (room ? null : 'letting new agents settle') };
}

/** Order machines for one issue. ok: false means it cannot run there at all; reasons are shown to the owner. */
export function rankMachines(machines, { repo, needsOs = 'any', jobs = [], limits = {} }) {
  const backups = (process.env.VECTOR_BACKUP_HOSTS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  return machines.map((m) => {
    const no = (why) => ({ id: m.id, label: m.label, ok: false, score: 0, reasons: [why] });
    const project = m.projects.get(repo.toLowerCase());
    if (!m.reachable) return no('not answering');
    if (!project) return no('does not have this project');
    const problem = platformProblem(m.os, needsOs);
    if (problem) return no(problem);
    if (!m.accounts.length) return no('no signed-in accounts');
    const reasons = ['has the project'];
    const fallback = backups.some((suffix) => m.label?.toLowerCase().endsWith(suffix));
    if (fallback) reasons.push('backup only because it is intermittently available');
    let score = 100;
    const mark = (points, why) => { score += points; reasons.push(why); };
    if (needsOs !== 'any') reasons.push(`runs ${needsOs}`);
    if (m.kind === 'desktop') reasons.push('always on'); else mark(-25, 'may sleep');
    const load = m.load ?? {};
    for (const [k, v] of Object.entries(load.pressure ?? {})) if (v !== 'none') mark(v === 'elevated' ? -15 : -40, `${k} under pressure`);
    if (load.cpuUsedPercent > 80) mark(-20, 'processor busy');
    if (load.memoryAvailableGb < 3) mark(-35, 'very little memory free'); else if (load.memoryAvailableGb < 6) mark(-10, 'memory is tight');
    if (load.diskFreeGb < 10 && load.pressure?.disk !== 'critical') mark(-25, 'disk nearly full');
    if (/Insync|Google Drive|OneDrive|Dropbox/i.test(project.root)) mark(-15, 'project is in a synced folder');
    const cap = capacity(m, { jobs, limit: limits[m.id] });
    const mine = cap.running;
    if (!cap.room) reasons.push(`full for now: ${cap.why}`);
    const others = Math.max(0, (m.running ?? 0) - mine);
    if (mine) reasons.push(`${mine} approved ${mine > 1 ? 'issues' : 'issue'} running`);
    if (others) mark(-4 * Math.min(others, 10), `${others} other ${others > 1 ? 'agents' : 'agent'} running`);
    if (m.local) score += 5; // equal otherwise: threads here can be followed even if the T3 connection lapses
    return { id: m.id, label: m.label, ok: true, score, reasons, fallback, ready: cap.room > 0, running: mine };
  }).sort((a, b) => !a.ok || !b.ok ? b.ok - a.ok : b.ready - a.ready
    // Count batch reservations too. Desktop and load preferences only break ties.
    || a.fallback - b.fallback || a.running - b.running || b.score - a.score);
}

/** Names learned from GitHub redirects for renamed repos, kept while their project still points at the same address. */
export function keepLearned(had, found) {
  for (const [k, v] of had) {
    const now = found.get(`${v.owner}/${v.name}`.toLowerCase());
    if (!found.has(k) && now?.projectId === v.projectId) found.set(k, now);
  }
  return found;
}

export function createMachines({ mcp, onChange, localId = localEnvironmentId(), ciStarts = youngCiJobs }) {
  const machines = new Map();
  let detailsAt = 0;
  let loadAt = 0;
  let refreshing = null;

  async function local(full) {
    const m = machines.get(localId) ?? { id: localId, local: true, readCiQueue: queuedCi, label: os.hostname(), os: OS[process.platform] ?? 'linux', kind: 'desktop', reachable: true, projects: new Map(), accounts: [] };
    m.accounts = await localAccounts();
    if (full) m.projects = keepLearned(m.projects, await localProjects());
    const ciJobs = await ciStarts();
    const { memoryStalled, ...memory } = readMemory();
    m.load = { cpuUsedPercent: Math.min(100, (os.loadavg()[0] / os.cpus().length) * 100), ...memory, ciJobs };
    machines.set(localId, m);
    if (mcp.connected()) try { await load(m); } catch (e) { console.warn('local load:', e.message); }
    // T3 does not report CI jobs or swap, and its reading is missing while T3 is unreachable. Never lower a level T3 has raised.
    m.load.ciJobs = ciJobs;
    m.load.swapFreePercent = memory.swapFreePercent;
    if (memoryStalled && (m.load.pressure?.memory ?? 'none') === 'none') m.load.pressure = { ...m.load.pressure, memory: 'elevated' };
    return m;
  }

  const at = (m) => (m.local ? {} : { environmentId: m.id });
  async function load(m) {
    const [env, threads] = await Promise.all([mcp.call('t3_environment_read', at(m), 12_000),
      mcp.call('t3_thread_list', { ...at(m), allProjects: true, statuses: ['running', 'queued', 'starting', 'preparing'], limit: 1 }, 12_000)]);
    Object.assign(m, { label: env.label, os: OS[env.platform.os] ?? env.platform.os, kind: env.platform.machine ?? 'unknown', load: { ...env.machine, diskFreeGb: env.machine.diskFreeGb }, running: threads.total ?? threads.threads.length });
  }

  /**
   * Ask a linked machine how it is, or join the request already under way. One that did not answer last time holds
   * the caller up only for a moment. It stays marked as not answering, so nothing is sent there, until it replies.
   */
  function ask(link, known, full) {
    const m = machines.get(link.environmentId) ?? { id: link.environmentId, local: false, label: link.label, projects: new Map(), accounts: [], full: false };
    machines.set(m.id, m);
    m.link = link; // a late reply is judged by the newest link
    if (m.asking && full) m.full = false; // the one under way may not cover the details, so the next one will
    m.asking ??= remote(m, known, full).catch((e) => console.warn(`${m.label}:`, e.message)).finally(() => { m.asking = null; });
    if (m.reachable !== false) return m.asking;
    return new Promise((resolve) => {
      let late = false;
      const timer = setTimeout(() => { late = true; resolve(); }, SUSPECT_MS);
      m.asking.then(() => { clearTimeout(timer); if (late) onChange(); resolve(); });
    });
  }

  const checkLink = ({ status, access }) => {
    if (status !== 'reachable') throw new Error('not answering');
    if (access !== 'full-access') throw new Error(`linked with ${access} only`);
  };
  async function remote(m, known, full) {
    const had = m.full;
    try {
      checkLink(m.link);
      const jobs = [load(m)];
      if (full || !m.full) {
        m.full = true; // cleared by a failure below, or by a request for details meanwhile
        jobs.push(mcp.call('orchestrator_capabilities', at(m), 20_000).then((c) => { m.providers = c.providers; }), projects(m));
      }
      await Promise.all(jobs);
      checkLink(m.link);
      m.reachable = true; m.error = null;
    } catch (e) { m.full &&= had; m.reachable = false; m.error = e.message; }
    m.accounts = remoteAccounts(m.providers ?? [], known);
  }

  async function projects(m) {
    const found = new Map();
    let cursor;
    do {
      const page = await mcp.call('t3_project_list', { ...at(m), limit: 100, ...(cursor ? { cursor } : {}) }, 20_000);
      for (const p of page.projects) {
        const r = p.repositoryIdentity;
        if (r?.provider === 'github' && !p.archivedAt && !p.workspaceRoot.replaceAll('\\', '/').includes('/.t3/scratch/')) {
          found.set(`${r.owner}/${r.name}`.toLowerCase(), { owner: r.owner, name: r.name, projectId: p.id, title: p.title, root: p.workspaceRoot });
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    m.projects = keepLearned(m.projects, found);
  }

  /** Pass patient before acting on a machine being out of reach: it also waits for replies still on their way. */
  async function refresh({ full = false, patient = full } = {}) {
    await (refreshing ??= (async () => {
      if (!full && Date.now() - loadAt < 45_000) return;
      const all = full || Date.now() - detailsAt > 10 * 60_000;
      const here = await local(all);
      if (mcp.connected()) {
        try {
          const { links } = await mcp.call('t3_environment_links', {}, 20_000);
          for (const id of machines.keys()) if (id !== localId && !links.some((l) => l.environmentId === id)) machines.delete(id);
          await Promise.all(links.map((l) => ask(l, here.accounts, all)));
        } catch (e) { console.warn('machines:', e.message); }
      }
      if (!mcp.connected()) for (const id of machines.keys()) if (id !== localId) machines.delete(id);
      loadAt = Date.now(); if (all) detailsAt = Date.now();
      onChange();
    })().finally(() => { refreshing = null; }));
    if (patient) await Promise.all([...machines.values()].map((m) => m.asking));
  }

  const threadUrl = (env, id) => `https://app.t3.codes/threads/${env}/${encodeURIComponent(id)}`;

  /** Start a thread on a machine. This PC goes through the CLI, so it works without the T3 connection. */
  async function start({ env, project, jobId, title, prompt, base, branch, pick, beforeStart }) {
    if (env === localId) {
      await run('git', ['-C', project.root, 'fetch', 'origin', base], { timeout: 120_000 });
      if (beforeStart && !beforeStart()) return null;
      const out = JSON.parse(await run('t3', ['thread', 'start', project.projectId, '-', '--title', title, ...pick.flags, '--worktree', `origin/${base}`, '--branch', branch, '--json'], { input: prompt, timeout: 180_000 }));
      return { threadId: out.threadId, link: threadUrl(env, out.threadId) };
    }
    if (beforeStart && !beforeStart()) return null;
    const out = await mcp.call('t3_thread_launch', {
      environmentId: env, projectId: project.projectId, title, message: prompt, modelSelection: pick.selection, runtimeMode: 'full-access',
      workspaceStrategy: { type: 'worktree', baseRef: `origin/${base}`, branch, startFromOrigin: true }, clientRequestId: `issue-triage-${jobId}`,
    }, 180_000);
    const threadId = out.threadId ?? out.thread?.threadId;
    if (!threadId) throw new Error(`T3 gave no thread id: ${JSON.stringify(out).slice(0, 200)}`);
    return { threadId, link: threadUrl(env, threadId) };
  }

  async function readThread(env, threadId, timeout) { // timeout applies to this PC only
    if (env === localId) {
      const { thread, messages } = JSON.parse(await run('t3', ['thread', 'show', threadId, '--messages', '3', '--json'], { timeout, readOnly: true }));
      return { thread, text: messages.filter((m) => m.role === 'assistant').at(-1)?.text };
    }
    const { thread, items } = await mcp.call('t3_thread_read', { environmentId: env, threadId, limit: 5, maxCharsPerItem: 20_000 });
    if (thread.pendingRequestCount > 0) thread.status = 'waiting';
    return { thread, text: items.filter((i) => i.type === 'assistant_message').sort((a, b) => a.position - b.position).at(-1)?.text };
  }

  /**
   * Read a thread. A routine check here passes quick, so a hung thread holds up the others for less time. A quick
   * read that runs out of time proves nothing: its error is marked inconclusive and the caller must change nothing.
   * The next try gets the full time, and only that one can show the thread is out of reach. A thread that needed
   * more than the quick time keeps the full time until it is faster, so a busy PC never discards the same read twice.
   */
  const slow = new Map(); // thread -> when it is next due a full-length read
  async function read(env, threadId, { quick = false } = {}) {
    if (!quick || env !== localId) return readThread(env, threadId); // linked machines have a short enough limit already
    const at = Date.now();
    const full = at >= (slow.get(threadId) ?? Infinity);
    try {
      const seen = await readThread(env, threadId, full ? undefined : QUICK_MS);
      if (Date.now() - at < QUICK_MS) slow.delete(threadId);
      return seen;
    } catch (e) {
      if (full) { slow.set(threadId, Date.now() + FULL_AGAIN_MS); throw e; }
      if (!e.timedOut) throw e;
      if (!slow.has(threadId)) slow.set(threadId, 0);
      throw Object.assign(new Error(`No answer in ${QUICK_MS / 1000}s. Trying again with longer.`, { cause: e }), { inconclusive: true });
    }
  }

  // The CLI can turn a send into an answer after our last status read.
  // Only T3 can enforce a new turn at delivery. Never fall back to the CLI.
  const queue = (env, threadId, message) => mcp.call('t3_thread_send', {
    ...at({ id: env, local: env === localId }), threadId, message, mode: 'queue',
  }, 60_000);

  const send = (env, threadId, message) => (env === localId
    ? run('t3', ['thread', 'send', threadId, '-'], { input: message })
    : mcp.call('t3_thread_send', { environmentId: env, threadId, message, mode: 'auto' }, 60_000));

  // Most workers are on the first page. Avoid opening dozens of threads every
  // minute, but let the caller check older workers and CLI-only machines too.
  async function recentThreads(env) {
    if (!mcp.connected()) return new Map();
    const page = await mcp.call('t3_thread_list', { ...at({ id: env, local: env === localId }), allProjects: true, limit: 100 }, 15_000);
    return new Map(page.threads.map(thread => [thread.threadId, thread]));
  }

  return {
    localId, threadUrl, refresh, start, read, send, queue, recentThreads, all: () => [...machines.values()], get: (id) => machines.get(id),
    summary: () => [...machines.values()].map((m) => ({ id: m.id, label: m.label, local: m.local, reachable: m.reachable, error: m.error ?? null, os: m.os, projects: m.projects.size, running: m.running ?? null, load: m.load ?? null })),
  };
}

/**
 * Memory figures from the text of Linux's /proc/meminfo and /proc/pressure/memory. memoryStalled means every task was
 * waiting on memory for 5% of the last minute or 10% of the last ten seconds: normal busy hours here peak near 3%, freezes pass 50%.
 */
export function memoryFrom(meminfo, pressure = '') {
  const kb = (name) => Number(meminfo.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))?.[1]);
  const [avg10, avg60] = (pressure.match(/^full avg10=([\d.]+) avg60=([\d.]+)/m) ?? []).slice(1).map(Number);
  return {
    memoryAvailableGb: kb('MemAvailable') / 1e6,
    swapFreePercent: kb('SwapTotal') > 0 ? (kb('SwapFree') / kb('SwapTotal')) * 100 : undefined,
    memoryStalled: avg10 >= 10 || avg60 >= 5,
  };
}

function readMemory() {
  try {
    const text = (path) => readFileSync(path, 'utf8');
    let pressure;
    try { pressure = text('/proc/pressure/memory'); } catch { /* a kernel without pressure figures */ }
    return memoryFrom(text('/proc/meminfo'), pressure);
  } catch { return { memoryAvailableGb: os.freemem() / 1e9, swapFreePercent: undefined, memoryStalled: false }; }
}
