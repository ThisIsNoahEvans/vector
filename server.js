import './lib/environment.js';
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, listWork, getSettings, setSettings } from './lib/db.js';
import { createSync } from './lib/sync.js';
import { createJobs, scheduleApproval } from './lib/jobs.js';
import { hostOverview } from './lib/hosts.js';
import { createMachines, localEnvironmentId } from './lib/machines.js';
import { createLaunchFile, recentLaunches } from './lib/runners.js';
import { createOrchestrator } from './lib/orchestrator.js';
import { createNotifier } from './lib/notify.js';
import { createGrok } from './lib/grok.js';
import { createMcp } from './lib/mcp.js';
import { routableAccounts } from './lib/routing.js';
import { run } from './lib/run.js';
import { sendResponse, sendStatic } from './lib/http.js';
import { createChanges } from './lib/changes.js';
import * as gh from './lib/github.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const collectorZip = join(ROOT, 'dist', 'vector-collector.zip');
const DATA = process.env.DATA_DIR || join(ROOT, 'data');
const PORT = Number(process.env.PORT || 4191);
const HOSTS = (process.env.HOSTS || '127.0.0.1').split(',').map((h) => h.trim());
const T3_LOCAL = process.env.T3_URL || 'http://127.0.0.1:3773';
const PROXIES = (process.env.PROXIES || '').split(',').map((h) => h.trim()).filter(Boolean);
// A public reverse proxy can offer a machine-only origin. Even a trusted
// loopback proxy cannot reach owner routes through this hostname.
const gateway = process.env.VECTOR_GATEWAY?.trim().toLowerCase();
if (gateway && !/^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/.test(gateway)) throw new Error('Use a hostname for VECTOR_GATEWAY');
const SYNC_EVERY = 10 * 60_000;

const db = openDb(join(DATA, 'triage.sqlite'));
let rev = Date.now();
let noteLaunches = () => {};
const onChange = () => { rev += 1; noteLaunches(); };
const changes = createChanges();
const mcp = createMcp({ file: join(DATA, 't3-access.json'), onChange });
// An empty machine can monitor itself while T3 is being installed.
let localId;
try { localId = localEnvironmentId(); } catch (err) {
  if (err.code !== 'ENOENT') throw err;
}
const machines = createMachines({ mcp, onChange, localId: localId || null });
const sync = createSync({ db, machines, onChange });
const jobs = createJobs({ db, machines, onChange, tellOrchestrator: async (job, message) => orchestrator.tell(job, message) });
const orchestrator = createOrchestrator({ db, jobs, machines, onChange });
// Tells the CI runner autoscaler on this PC about agents that have just started. A test copy must not overwrite the live list.
if (localId && process.env.NO_BACKGROUND !== '1' && process.platform === 'linux') {
  noteLaunches = createLaunchFile({ read: () => recentLaunches(jobs.live(), machines.localId) });
  noteLaunches();
}
// The address the tunnel serves, learned from the owner's own signed-in visits.
const publicUrl = () => db.prepare("SELECT value FROM settings WHERE key = 'publicUrl'").get()?.value ?? null;
const notifier = createNotifier({ db, jobs, publicUrl, onChange,
  botUrl: () => gateway ? 'https://' + gateway : publicUrl() });
process.env.APM_DATA_DIR ||= join(DATA, 'monitor');
process.env.APM_TRUST_PROXY ||= PROXIES.join(',');
if (!localId) process.env.VECTOR_NO_T3 = '1';
const monitor = await import('./monitor/src/server.js');
function overview() {
  const { snapshot, active, history } = monitor.currentSample();
  return { ...hostOverview(snapshot, active), t3Installed: Boolean(localId), collectorAvailable: existsSync(collectorZip), gateway: gateway ? 'https://' + gateway : null,
    history: history.map(({ ts, cpuPct, memPct }) => ({ ts, cpuPct, memPct })) };
}
if (process.env.NO_BACKGROUND !== '1') monitor.subscribeAlerts(notifier.record);
const grok = createGrok({ db, jobs, notifier, overview, monitor: monitor.readTelemetry });
let dispatchTimer;
function dispatchSoon() {
  if (process.env.NO_BACKGROUND === '1' || dispatchTimer) return;
  dispatchTimer = setTimeout(async () => {
    dispatchTimer = null;
    try {
      await machines.refresh();
      await orchestrator.supervise();
    } catch (e) { console.warn('dispatch:', e.message); }
  }, 1000);
}
const work = async () => {
  await orchestrator.assign();
  if (orchestrator.active()?.dispatch) dispatchSoon();
  jobs.pump();
};

/* Access: this machine and the listed proxies are trusted; anything else needs the key, kept as a cookie. */
const keyFile = join(DATA, 'access-key');
mkdirSync(DATA, { recursive: true, mode: 0o700 });
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(24).toString('base64url'), { mode: 0o600 });
const key = readFileSync(keyFile, 'utf8').trim();
const grokKeyFile = join(DATA, 'grok-key');
if (!existsSync(grokKeyFile)) writeFileSync(grokKeyFile, randomBytes(32).toString('base64url'), { mode: 0o600 });
const grokKey = readFileSync(grokKeyFile, 'utf8').trim();
const digest = (s) => createHash('sha256').update(s).digest();
const session = digest(`session:${key}`).toString('hex');
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const isLocal = (req) => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress);
const signedIn = (req) => isLocal(req) || viaProxy(req) || same(req.headers.cookie?.match(/(?:^|; )triage=([^;]+)/)?.[1] ?? '', session);
// Refusing unknown Host names stops another website reaching this server through DNS rebinding.
// A listed proxy (the Cloudflare tunnel) passes on its own public name. It has already signed its visitors in, so they need no key.
const viaProxy = (req) => PROXIES.includes(req.socket.remoteAddress.replace(/^::ffff:/, ''));
const isHttps = (req) => (viaProxy(req) || (gateway && req.headers.host?.toLowerCase() === gateway)) && req.headers['x-forwarded-proto'] === 'https';
const hostOk = (req) => viaProxy(req) || [...HOSTS, 'localhost'].some((h) => req.headers.host === `${h}:${PORT}`);

const row = (id) => {
  const r = db.prepare('SELECT * FROM issues WHERE id = ?').get(String(id));
  if (!r) throw new Error('No such issue');
  return r;
};

function state() {
  const { issues, jobs: list } = listWork(db, jobs.all());
  const { report, ...run } = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get() ?? {};
  return { rev, issues, jobs: list, run: run.id ? { ...run, report, link: run.thread_id && machines.threadUrl(machines.localId, run.thread_id) } : null, grok: { ...notifier.status(), publicUrl: gateway ? 'https://' + gateway : publicUrl() }, status: sync.status, settings: getSettings(db), accounts: routableAccounts(machines.all()),
    machines: machines.summary().map((m) => ({ ...m, room: jobs.roomOn(m.id, list) })), t3: { connected: mcp.connected(), expiresAt: mcp.expiresAt() } };
}

/**
 * A tab names the rev it has. One that also names its epoch can be sent only what changed since; a tab from before
 * that existed gets everything. So does any tab whose rev is unknown here, such as after a restart.
 */
function stateFor(q) {
  const from = q.has('rev') ? Number(q.get('rev')) : NaN;
  const knows = q.get('epoch') === changes.epoch;
  if (from === rev && (knows || !q.has('epoch'))) return { rev, unchanged: true };
  // Reading the state once per rev is enough for every tab that follows changes. Other requests always read it again.
  if (!knows || changes.held() !== rev) rev = changes.update(state(), rev);
  return Buffer.from((knows && changes.since(from)) || changes.full());
}

/** Run one action over many issues and report each failure instead of stopping at the first. */
async function each(ids, fn) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw new Error('Choose between 1 and 200 issues');
  const failed = [];
  for (const id of ids) {
    try { await fn(row(id)); } catch (e) {
      failed.push({ id, error: /UNIQUE/.test(e.message) ? 'Already approved' : e.message });
    }
  }
  onChange();
  return { ok: failed.length === 0, failed };
}

const text = (v, max = 20_000) => {
  if (v == null) return '';
  if (typeof v !== 'string' || v.length > max) throw new Error('Text is too long');
  return v.trim();
};

const api = {
  'GET /api/overview': overview,
  'GET /api/state': (_, q) => stateFor(q),
  'GET /api/issue': async (_, q) => { const r = row(q.get('id')); return gh.issueDetail(r.repo, r.number); },
  'GET /api/plan': (_, q) => jobs.plan(row(q.get('id')).id, q.get('env') || undefined),
  'POST /api/plan': async (b) => {
    const { id } = row(b.id);
    await machines.refresh({ full: true });
    return jobs.plan(id, b.env || undefined);
  },
  'POST /api/approve': async (b) => {
    const out = await each(b.ids, (r) => {
      if (!r.open) throw new Error('This issue is closed');
      return jobs.approve(r.id, { pick: b.pick ?? null, note: text(b.note) });
    });
    scheduleApproval(work);
    return out;
  },
  'POST /api/close': (b) => {
    const why = text(b.comment);
    if (!gh.CLOSE_REASONS.includes(b.reason)) throw new Error('Unknown close reason');
    if (b.reason === 'duplicate' && !Number.isInteger(b.duplicateOf)) throw new Error('Which issue is it a duplicate of?');
    const body = [b.reason === 'duplicate' ? `Duplicate of #${b.duplicateOf}` : '', why].filter(Boolean).join('\n\n');
    return each(b.ids, async (r) => {
      if (jobs.live().some((j) => j.issue_id === r.id && ['starting', 'running', 'waiting'].includes(j.state))) throw new Error('An agent is working on this');
      if (body) await gh.comment(r.repo, r.number, body);
      await gh.closeIssue(r.repo, r.number, b.reason);
      db.prepare('UPDATE issues SET open = 0 WHERE id = ?').run(r.id);
      db.prepare("UPDATE jobs SET state = 'cancelled', ended_at = ? WHERE issue_id = ? AND state IN ('queued', 'needs_you')").run(Date.now(), r.id);
    });
  },
  'POST /api/reopen': (b) => each(b.ids, async (r) => {
    await gh.reopenIssue(r.repo, r.number);
    db.prepare('UPDATE issues SET open = 1 WHERE id = ?').run(r.id);
  }),
  'POST /api/comment': async (b) => {
    const r = row(b.id);
    const body = text(b.body, 60_000);
    if (!body) throw new Error('Write a comment first');
    await gh.comment(r.repo, r.number, body);
    return { ok: true };
  },
  'POST /api/later': (b) => each(b.ids, (r) => { db.prepare('UPDATE issues SET later = ? WHERE id = ?').run(b.later ? 1 : 0, r.id); }),
  'POST /api/job': async (b) => { await jobs.act(b.id, b.action, text(b.message)); await work(); return { ok: true }; },
  'POST /api/run': async (b) => {
    const out = await orchestrator.command(b);
    if (['ask', 'report'].includes(b.action)) notifier.soon();
    if (['handover', 'done', 'ask'].includes(b.action)) dispatchSoon();
    return out;
  },
  'POST /api/run/resume': () => { orchestrator.resume(); return { ok: true }; },
  'GET /api/grok': () => ({ key: grokKey, url: gateway ? 'https://' + gateway + '/mcp' : publicUrl() && `${publicUrl()}/mcp` }),
  'POST /api/grok/test': async () => { await notifier.test(); return { ok: true }; },
  'POST /api/t3/finish': async (b) => { await connectT3(new URL(text(b.url)).searchParams); return { ok: true }; },
  'POST /api/t3/disconnect': async () => { mcp.disconnect(); await machines.refresh({ full: true }); return { ok: true }; },
  'POST /api/sync': () => { db.prepare('UPDATE issues SET ai_tries = 0').run(); void sync.sync(); return { ok: true }; },
  'POST /api/settings': (b) => { setSettings(db, b); onChange(); void work().catch((e) => console.warn(e.message)); return getSettings(db); },
};

async function connectT3(params) {
  await mcp.finish(params);
  void sync.sync(); // reads the other machines, and any repos only they have
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const FILES = new Set(['/index.html', '/shell.js', '/startup.js', '/infrastructure.css', '/app.js', '/workspace.js', '/workspace.css', '/style.css', '/icon.svg', '/fonts/geist.woff2', '/fonts/geist-mono.woff2']);

async function body(req) {
  let s = '';
  for await (const chunk of req.setEncoding('utf8')) { s += chunk; if (s.length > 200_000) throw new Error('Request too large'); }
  return JSON.parse(s || '{}');
}

const login = failed => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Vector</title>
<link rel="icon" href="/icon.svg"><script src="/startup.js"></script><link rel="stylesheet" href="/style.css">
</head><body class="vector sign-in">
<main><form class="login" method="post" action="/login">
<h1><img src="/icon.svg" width="32" height="32" alt="">Vector</h1>
<label for="k">Hub access key</label>
<input id="k" name="key" type="password" autocomplete="current-password" required autofocus aria-describedby="help${failed ? ' problem' : ''}">
${failed ? '<p id="problem" role="alert">That key did not match. Check the hub access key and try again.</p>' : ''}
<p id="help">Find your key in <code>data/access-key</code> on the machine running Vector.</p>
<button type="submit" class="primary">Sign in</button>
</form></main></body></html>`;

async function fromGrok(req, path, send) {
  if (req.method !== 'POST') return send(405, { error: 'Use POST' });
  if (!same(req.headers.authorization ?? '', `Bearer ${grokKey}`)) { await new Promise((r) => setTimeout(r, 1000)); return send(401, { error: 'Wrong or missing key' }); }
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return send(415, { error: 'Send JSON' });
  try {
    const m = await body(req);
    if (path === '/hooks/answer') return send(200, await grok.answer(m));
    const reply = await grok.rpc(m);
    return reply ? send(200, reply) : send(202, '', 'text/plain');
  } catch (e) { return send(400, { error: e.message }); }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const send = (code, data, type = 'application/json') => sendResponse(req, res, code, data, type);
  res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' https: data:; media-src https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-content-type-options', 'nosniff');
  if (gateway && req.headers.host?.toLowerCase() === gateway) {
    if (!isLocal(req) && !process.env.APM_TRUST_PROXY.split(',').map((s) => s.trim()).includes(req.socket.remoteAddress.replace(/^::ffff:/, '')))
      return send(421, { error: 'Unknown proxy' });
    if (req.headers['x-forwarded-proto'] !== 'https') return send(403, { error: 'HTTPS required' });
    if (!['/mcp', '/hooks/answer'].includes(url.pathname) && !url.pathname.startsWith('/api/companion/'))
      return send(404, { error: 'Not found' });
  } else if (!hostOk(req)) return send(421, { error: 'Unknown host' });
  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`) return send(403, { error: 'Cross-site request refused' });

  if (url.pathname === '/mcp' || url.pathname === '/hooks/answer') return fromGrok(req, url.pathname, send);
  if (url.pathname.startsWith('/api/companion/')) return monitor.handleRequest(req, res);
  if (req.headers.authorization) return send(403, { error: 'Use the dashboard sign-in' });
  if (url.pathname === '/login') {
    let given = url.searchParams.get('key');
    if (req.method === 'POST') { let s = ''; for await (const c of req) { s += c; if (s.length > 1000) break; } given = new URLSearchParams(s).get('key'); }
    if (given && same(given, key)) {
      res.writeHead(303, { location: '/', 'set-cookie': `triage=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${isHttps(req) ? '; Secure' : ''}` });
      return res.end();
    }
    if (given) await new Promise((r) => setTimeout(r, 1000));
    return send(given ? 401 : 200, login(Boolean(given)), TYPES['.html']);
  }
  const path = ['/', '/inspect', '/inspect/', '/inspect/index.html'].includes(url.pathname) ? '/index.html' : url.pathname;
  if (['/style.css', '/startup.js', '/icon.svg'].includes(path) || path.startsWith('/fonts/') || signedIn(req)) {
    if (req.method === 'GET' && FILES.has(path)) return sendStatic(req, res, join(ROOT, 'public', path), TYPES[extname(path)], { immutable: path.startsWith('/fonts/') });
  } else if (!path.startsWith('/api/')) {
    res.writeHead(303, { location: '/login' });
    return res.end();
  } else return send(401, { error: 'Sign in first' });

  if (path === '/vector-collector.zip' && req.method === 'GET' && existsSync(collectorZip)) {
    res.setHeader('content-disposition', 'attachment; filename="vector-collector.zip"');
    return sendStatic(req, res, collectorZip, 'application/zip');
  }

  if (path === '/t3/connect' && req.method === 'GET') {
    // T3 only sends sign-ins back to a localhost address. From another device that page will not load, and its address is pasted into Settings.
    const base = isLocal(req) ? T3_LOCAL : (await run('t3', ['mcp', 'url'])).trim().replace(/\/mcp$/, '');
    res.writeHead(303, { location: await mcp.begin(base, `http://127.0.0.1:${PORT}/t3/callback`) });
    return res.end();
  }
  if (path === '/t3/callback' && req.method === 'GET') {
    try { await connectT3(url.searchParams); } catch (e) { return send(400, `<!doctype html><meta charset="utf-8"><title>Vector</title><p>${e.message.replace(/[<&]/g, '')} <a href="/">Back to Vector</a>`, TYPES['.html']); }
    res.writeHead(303, { location: '/' });
    return res.end();
  }

  if (isHttps(req) && signedIn(req) && publicUrl() !== `https://${req.headers.host}`) {
    db.prepare("INSERT INTO settings VALUES ('publicUrl', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`https://${req.headers.host}`);
    onChange();
  }
  const fn = api[`${req.method} ${path}`];
  if (!fn) {
    // The inspector shares this listener. Keep its assets under /inspect/ and
    // route only its own API paths. Never forward arbitrary paths or /mcp.
    if (path.startsWith('/inspect/') && req.method === 'GET') {
      const asset = path.slice('/inspect'.length);
      if (!/^\/(?:[a-zA-Z0-9.-]+)?$/.test(asset)) return send(404, { error: 'Not found' });
      req.url = asset + url.search;
    } else if (!/^\/(?:api\/(?:actions|alerts|auth|docker|fleet|forecasts|health|history|limits|push|runners|stats|storage|stream|timeline|usage|worktrees)(?:\/|$)|icons\/|manifest\.webmanifest$)/.test(path)) {
      return send(404, { error: 'Not found' });
    }
    return monitor.handleRequest(req, res, { owner: true });
  }
  // A custom header cannot be sent cross-site without permission this server never gives.
  if (req.method === 'POST' && req.headers['x-triage'] !== '1') return send(403, { error: 'Missing request header' });
  try { send(200, await fn(req.method === 'POST' ? await body(req) : null, url.searchParams)); } catch (e) { send(400, { error: e.message }); }
}

for (const host of HOSTS) {
  http.createServer((req, res) => handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); }))
    .on('error', (e) => { console.error(`${host}: ${e.message}`); if (host === '127.0.0.1') process.exit(1); }) // the LAN address may change; keep serving this PC
    .listen(PORT, host, () => {
      if (host === '127.0.0.1') writeFileSync(join(DATA, 'hub-port'), String(PORT), { mode: 0o600 });
      console.log(`http://${host}:${PORT}`);
    });
}

const loop = async (fn, ms) => { for (;;) { try { await fn(); } catch (e) { console.error(e); } await new Promise((r) => setTimeout(r, ms)); } };
if (process.env.NO_BACKGROUND !== '1') {
  if (localId) {
    loop(() => sync.sync(), SYNC_EVERY);
    loop(() => orchestrator.monitor(), 60_000);
    loop(async () => { await machines.refresh(); await jobs.supervise(); await orchestrator.supervise(); jobs.pump(); }, 30_000);
  }
  loop(() => notifier.flush(), 30_000);
}
