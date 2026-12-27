import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { openDb, listWork } from '../lib/db.js';
import { createChanges } from '../lib/changes.js';
import { createJobs } from '../lib/jobs.js';

const ROOT = path.join(import.meta.dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const cut = (from, to) => {
  const a = app.indexOf(from); const b = app.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `Could not find ${from} in public/app.js`);
  return app.slice(a, b);
};

/** A tab running the page's own code for reading state and showing decisions early. `cached` is what an earlier visit saved. */
function tab(call, cached = null) {
  const box = { call, saved: cached && JSON.stringify(cached), draws: 0, navigator: { onLine: true }, DOMException };
  Object.assign(box, { store: { set: (_, v) => { box.saved = JSON.stringify(v); } }, draw: () => { box.draws++; }, drawFrame() {}, drawDetail() {}, $: () => null });
  vm.runInNewContext(`let S = null, base = null, stale = false, conn, failCount = 0, lastError, view = 'decide', current = null;
    ${app.includes('/* Lookups over S') ? cut('/* Lookups over S', 'const labels') : cut('const liveJob =', '\n')}
    ${cut('function applyLocalDecision', 'const BATCH_LIMIT')}
    ${cut('/** The state that a reply', 'let pollTimer')}
    if (saved) { S = base = JSON.parse(saved); stale = true; }
    Object.assign(this, { refresh, applyLocalDecision, applyChanges, shown: () => S, base: () => base, setBase: (s) => { S = base = s; } });`, box);
  return box;
}
const json = JSON.stringify;

/* ---------- the record of changes, without a server ---------- */
const state = (issues, jobs = [], extra = {}) => ({ rev: 0, issues, jobs, status: { sorting: 0 }, ...extra });
const { applyChanges } = tab();
const step = (c, old, rev) => { const text = c.since(old.rev); return text ? applyChanges(old, JSON.parse(text)) : JSON.parse(c.full()); };

test('only what changed is sent, and content that changed without a new rev is given one', () => {
  const c = createChanges();
  const issues = Array.from({ length: 50 }, (_, n) => ({ id: `r#${n}`, title: `Issue ${n}` }));
  assert.equal(c.update(state(issues), 100), 100);
  const first = JSON.parse(c.full());
  assert.deepEqual(first, { rev: 100, epoch: c.epoch, issues, jobs: [], status: { sorting: 0 } });

  assert.equal(c.update(state(issues), 100), 100, 'the same content keeps its rev');
  assert.deepEqual(JSON.parse(c.since(100)), { rev: 100, epoch: c.epoch, from: 100, lists: {}, set: {} });

  issues[3] = { id: 'r#3', title: 'Renamed' };
  assert.equal(c.update(state(issues), 100), 101, 'new content never shares a rev with old content');
  assert.deepEqual(JSON.parse(c.since(100)).lists, { issues: { size: 50, gone: [], at: [3], put: [issues[3]] } });
  assert.deepEqual(JSON.parse(c.since(100)).set, {});

  assert.equal(c.update(state(issues, [], { status: { sorting: 9 } }), 105), 105);
  assert.deepEqual(JSON.parse(c.since(101)).lists, {});
  assert.deepEqual(JSON.parse(c.since(101)).set, { status: { sorting: 9 } });
  assert.equal(json(step(c, first)), c.full());
});

test('everything is sent for a rev that is unknown, from the future, or not a number', () => {
  const c = createChanges();
  assert.equal(c.since(100), null, 'nothing is held yet');
  c.update(state([{ id: 1, text: 'x'.repeat(500) }]), 100);
  assert.ok(c.since(100));
  for (const rev of [99, 101, 0, -1, 100.5, NaN, Infinity, null, undefined, '100']) assert.equal(c.since(rev), null, String(rev));
});

test('everything is sent when the changes would be no smaller', () => {
  const c = createChanges();
  const all = (title) => state(Array.from({ length: 20 }, (_, id) => ({ id, title })));
  c.update(all('a'), 1);
  c.update(all('b'), 2);
  assert.equal(c.since(1), null);
});

test('removed ids are forgotten beyond a limit, and tabs from before then get everything', () => {
  const c = createChanges({ maxGone: 3 });
  const keep = { id: 'keep', text: 'x'.repeat(2000) };
  const ids = (from) => Array.from({ length: 10 - from }, (_, n) => ({ id: n + from }));
  const seen = [];
  for (let n = 0; n <= 10; n++) { c.update(state([...ids(n), keep]), n + 1); seen.push(JSON.parse(c.full())); }
  // Removed at revs 2 to 11. Only the last three are held.
  for (const old of seen.slice(0, 7)) assert.equal(c.since(old.rev), null);
  for (const old of seen.slice(7)) assert.equal(json(step(c, old)), c.full(), `from ${old.rev}`);
  assert.ok(c.since(8));
});

test('order is kept for records that are added, removed, put back, changed or moved', () => {
  const c = createChanges();
  const pad = { id: 'pad', text: 'x'.repeat(5000) };
  const orders = ['abcdef', 'bcdef', 'bdef', 'abdef', 'abcdef', 'xabcdefy', 'fedcba', 'fbedca', '', 'cab', 'abc'];
  const seen = [];
  orders.forEach((o, n) => {
    c.update(state([pad, ...o].map((id) => (id === pad ? pad : { id })), [...o].reverse().map((id) => ({ id }))), n + 1);
    seen.push(JSON.parse(c.full()));
    for (const old of seen) { assert.ok(c.since(old.rev)); assert.equal(json(step(c, old)), c.full(), `${old.rev} to ${n + 1}`); }
  });
});

test('changes are refused by any state other than the exact one they were made from', () => {
  const c = createChanges();
  const rows = (n) => state(Array.from({ length: n }, (_, id) => ({ id, text: 'x'.repeat(50) })));
  c.update(rows(9), 1);
  const old = JSON.parse(c.full());
  c.update(rows(10), 2);
  const d = JSON.parse(c.since(1));
  assert.equal(applyChanges(old, d).issues.length, 10);
  assert.equal(old.issues.length, 9, 'the old state is not edited');
  assert.throws(() => applyChanges({ ...old, rev: 0 }, d));
  assert.throws(() => applyChanges({ ...old, epoch: 'other' }, d));
  assert.throws(() => applyChanges({ ...old, issues: old.issues.slice(1) }, d));
});

const random = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const AWKWARD = ['plain', 'quotes " and \\', 'é 🎉 \u2028 \u0000', 'half \ud83c', '</script>', '', '__proto__'];

/** One random write to the database, of every kind the app makes. */
function write(db, r) {
  const any = (a) => a[Math.floor(r() * a.length)];
  const words = () => Array.from({ length: 1 + Math.floor(r() * 12) }, () => any(AWKWARD) + Math.floor(r() * 1e6)).join(' ');
  const n = 1 + Math.floor(r() * 60); const id = `a/b#${n}`;
  const put = () => db.prepare('INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET open = 1, data = excluded.data')
    .run(id, 'a/b', n, json({ number: n, title: words(), url: `https://example.invalid/${n}`, body: words(), comments: [] }), 'h');
  const job = db.prepare('SELECT id, issue_id FROM jobs ORDER BY random() LIMIT 1').get();
  any([put, put, put,
    () => db.prepare('UPDATE issues SET open = 0 WHERE id = ?').run(id),
    () => db.prepare('UPDATE issues SET open = 1 WHERE id = ?').run(id),
    () => db.prepare('UPDATE issues SET open = 1 - open WHERE number % 7 = ?').run(n % 7),
    () => db.prepare('UPDATE issues SET later = 1 - later WHERE id = ?').run(id),
    () => db.prepare('UPDATE issues SET ai = ?, ai_error = NULL WHERE id = ?').run(json({ summary: words() }), id),
    () => db.prepare('UPDATE issues SET ai_error = ? WHERE id = ?').run(words(), id),
    () => { if (db.prepare('SELECT 1 FROM issues WHERE id = ?').get(id)) db.prepare("INSERT OR IGNORE INTO jobs (issue_id, state, auto, created_at) VALUES (?, 'queued', 1, 5)").run(id); },
    () => job && db.prepare("UPDATE jobs SET state = 'done', detail = ? WHERE id = ?").run(words(), job.id),
    () => job && db.prepare('UPDATE jobs SET notified = 1 - ifnull(notified, 0) WHERE id = ?').run(job.id),
    () => db.prepare("INSERT INTO runs (state, tried, report, created_at) VALUES ('active', '[]', ?, 0)").run(words()),
  ])();
}

test('after any random writes, every tab that applies changes holds exactly the full state, however far behind it was', () => {
  for (const seed of [1, 2, 3, 4]) {
    const r = random(seed); const db = openDb(':memory:');
    const jobs = createJobs({ db, onChange() {}, machines: { get: () => undefined, all: () => [], localId: 'local' } });
    const read = () => ({ rev, ...listWork(db, jobs.all()), run: db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get() ?? null, status: { sorting: Math.floor(r() * 3) } });
    const c = createChanges({ maxGone: 15 });
    let rev = 1000; let deltas = 0; let fulls = 0;
    const tabs = Array(6).fill(null);
    for (let n = 0; n < 700; n++) {
      for (let k = Math.floor(r() * 4); k >= 0; k--) write(db, r);
      if (r() < 0.7) rev += 1 + Math.floor(r() * 3); // the rest are writes that do not say so
      const now = read();
      rev = c.update(now, rev);
      assert.equal(c.full(), json({ rev, epoch: c.epoch, ...now, rev }).replace(/^\{"rev":(\d+),"epoch":"([^"]+)"/, `{"rev":${rev},"epoch":"${c.epoch}"`));
      tabs.forEach((old, t) => {
        if (n && r() > 1 / (1 + t * t)) return; // later tabs fall further behind
        const text = old && c.since(old.rev);
        text ? deltas++ : fulls++;
        tabs[t] = text ? applyChanges(old, JSON.parse(text)) : JSON.parse(c.full());
        assert.equal(json(tabs[t]), c.full(), `seed ${seed}, step ${n}, tab ${t}`);
      });
    }
    assert.ok(deltas > 300 && fulls > 6, `both kinds of reply were tested: ${deltas} and ${fulls}`);
  }
});

/* ---------- a real server ---------- */
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/** A proxy that passes on only the first bytes of what the server sends, then drops the connection. */
const cutting = (port, bytes) => new Promise((ok) => {
  const s = net.createServer((c) => {
    const up = net.connect(port, '127.0.0.1'); let left = bytes;
    c.on('error', () => {}).on('close', () => up.destroy()).pipe(up.on('error', () => {}));
    up.on('data', (d) => { if (left <= 0) return; const part = d.subarray(0, left); left -= part.length; c.write(part, () => { if (left <= 0) c.destroy(); }); });
  }).listen(0, '127.0.0.1', () => ok(s));
});

async function site(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-changes-'));
  for (const d of ['bin', 't3/userdata']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 't3/userdata/environment-id'), 'env-test');
  const port = await freePort(); let child;
  const db = openDb(path.join(dir, 'triage.sqlite'));
  db.exec('PRAGMA busy_timeout = 5000');
  const start = async () => {
    child = spawn(process.execPath, ['--no-warnings', 'server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
      env: { PATH: path.join(dir, 'bin'), HOME: dir, DATA_DIR: dir, PORT: String(port), HOSTS: '127.0.0.1', NO_BACKGROUND: '1', T3CODE_HOME: path.join(dir, 't3'), T3_URL: 'http://127.0.0.1:1' } });
    await new Promise((ok, no) => { child.stdout.once('data', ok); child.once('exit', () => no(new Error('the server did not start'))); });
  };
  const stop = () => new Promise((ok) => { if (child.exitCode !== null || child.signalCode) return ok(); child.once('exit', ok); child.kill('SIGKILL'); });
  t.after(async () => { await stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const log = [];
  /** Like call() in the page. `cutAfter` sends it through a connection that drops after that many bytes of the answer. */
  const call = async (url, body, { cutAfter } = {}) => {
    const cut = cutAfter && await cutting(port, cutAfter);
    try {
      return await new Promise((ok, no) => {
        const q = http.request({ host: '127.0.0.1', port: cut ? cut.address().port : port, path: url, agent: false, method: body ? 'POST' : 'GET', headers: { host: `127.0.0.1:${port}`, ...(body ? { 'content-type': 'application/json', 'x-triage': '1' } : {}) } }, (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (d) => { text += d; }).on('error', no).on('end', () => {
            const d = JSON.parse(text);
            if (!body) log.push({ url, bytes: text.length, kind: d.unchanged ? 'unchanged' : d.from === undefined ? 'full' : 'changes' });
            res.statusCode < 400 ? ok(d) : no(new Error(d.error));
          });
        });
        q.on('error', no).end(body && json(body));
      });
    } finally { cut?.close(); }
  };
  await start();
  return { db, call, log, start, stop, bump: () => call('/api/settings', { maxPerRepo: 1 }) };
}
const seedIssues = (db, n = 60) => { for (let i = 1; i <= n; i++) db.prepare('INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, ?)').run(`a/b#${i}`, 'a/b', i, json({ number: i, title: `Issue ${i}`, url: `https://example.invalid/${i}`, body: 'text', comments: [] }), 'h'); };
/** The tab holds what a new tab would be sent. A new read may find writes nothing announced, which the tab then follows. */
async function upToDate(s, page) {
  await page.refresh();
  const fresh = await s.call('/api/state');
  if (fresh.rev !== page.base().rev) await page.refresh();
  assert.equal(json(page.base()), json(fresh));
  assert.equal(json(page.shown()), json(fresh));
  assert.equal(page.saved, json(fresh));
}

test('a tab on a real server follows random writes, with and without a new rev', async (t) => {
  const s = await site(t); const r = random(9); seedIssues(s.db);
  const page = tab(s.call); const slow = tab(s.call);
  for (let n = 0; n < 120; n++) {
    for (let k = Math.floor(r() * 3); k >= 0; k--) write(s.db, r);
    if (r() < 0.6) await s.bump();
    await upToDate(s, page);
    if (n % 9 === 0) await upToDate(s, slow);
  }
  assert.ok(s.log.filter((x) => x.kind === 'changes').length > 80);
});

test('old tabs still get everything or "unchanged", and a rev from before a restart gets everything', async (t) => {
  const s = await site(t); seedIssues(s.db);
  const full = await s.call('/api/state');
  assert.equal(full.issues.length, 60);
  assert.deepEqual(await s.call(`/api/state?rev=${full.rev}`), { rev: full.rev, unchanged: true });
  await s.bump();
  const next = await s.call(`/api/state?rev=${full.rev}`);
  assert.equal(next.from, undefined);
  assert.equal(next.issues.length, 60);
  // A tab that names the epoch is sent changes, except from a rev or epoch this server does not know.
  const ask = (rev, epoch) => s.call(`/api/state?rev=${rev}&epoch=${epoch}`);
  await s.bump();
  assert.equal((await ask(next.rev, next.epoch)).from, next.rev);
  const { rev } = await s.call('/api/state');
  for (const [a, b] of [[rev, 'other'], [rev, ''], [rev + 50, next.epoch], [1, next.epoch], ['', next.epoch], ['x', next.epoch]]) assert.equal((await ask(a, b)).issues?.length, 60, `${a} ${b}`);

  const page = tab(s.call);
  await page.refresh();
  await s.stop();
  s.db.prepare('UPDATE issues SET open = 0 WHERE number = 5').run();
  await assert.rejects(page.refresh());
  assert.equal(page.shown().issues.length, 60, 'the page keeps what it had');
  await s.start();
  await upToDate(s, page);
  assert.equal(page.shown().issues.length, 59);
});

test('a reload or a new connection fetches only changes, and an unusable saved state fetches everything', async (t) => {
  const s = await site(t); seedIssues(s.db);
  const first = tab(s.call);
  await first.refresh(true);
  const saved = JSON.parse(first.saved);
  s.db.prepare('UPDATE issues SET open = 0 WHERE number = 5').run();
  await s.bump();
  const kinds = async (page) => { s.log.length = 0; await page.refresh(true); const k = s.log.map((x) => x.kind); await upToDate(s, page); return k; };
  assert.deepEqual(await kinds(tab(s.call, saved)), ['changes']);
  assert.deepEqual(await kinds(first), ['changes']);
  assert.deepEqual(await kinds(first), ['unchanged']);
  const { epoch, ...older } = saved; // saved by the version before this
  assert.deepEqual(await kinds(tab(s.call, older)), ['full']);
  assert.deepEqual(await kinds(tab(s.call, { ...saved, epoch: 'restarted' })), ['full']);
  assert.deepEqual(await kinds(tab(s.call, { ...saved, issues: saved.issues.slice(9) })), ['changes', 'full']);
});

test('a decision shown early never outlives the server\'s answer', async (t) => {
  const s = await site(t); seedIssues(s.db);
  const page = tab(s.call);
  await page.refresh();
  const guesses = () => page.shown().jobs.filter((j) => String(j.id).startsWith('pending-'));

  // Confirmed: the guess gives way to the real record.
  page.applyLocalDecision('/api/approve', ['a/b#1', 'a/b#2'], { pick: null });
  assert.equal(guesses().length, 2);
  s.db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at) VALUES ('a/b#1', 'queued', 1, 5)").run();
  await s.bump();
  await upToDate(s, page);
  assert.deepEqual(page.shown().jobs.map((j) => j.issue_id), ['a/b#1']);

  // Never happened: records the server has no change for go back too.
  page.applyLocalDecision('/api/later', ['a/b#3'], { later: true });
  page.applyLocalDecision('/api/close', ['a/b#4'], {});
  page.applyLocalDecision('/api/approve', ['a/b#5'], { pick: null });
  assert.equal(page.shown().issues.length, 59);
  assert.equal(page.base().issues.length, 60, 'the server\'s state is not edited');
  await s.bump();
  await upToDate(s, page);
  // The same with nothing new on the server at all.
  page.applyLocalDecision('/api/approve', ['a/b#5'], { pick: null });
  await page.refresh(true);
  assert.equal(guesses().length, 0);

  // A poll sent before the decision says nothing about it.
  const poll = page.refresh();
  page.applyLocalDecision('/api/approve', ['a/b#6'], { pick: null });
  await poll;
  assert.equal(guesses().length, 1);
  await page.refresh(true);
  assert.equal(guesses().length, 0);
});

test('overlapping answers apply to the state they were asked from, and an older one never replaces a newer one', async (t) => {
  const s = await site(t); seedIssues(s.db);
  let hold = null;
  const page = tab(async (...a) => { const wait = hold; hold = null; const d = await s.call(...a); await wait; return d; });
  await page.refresh();
  for (const order of ['older last', 'newer last']) {
    let release; hold = new Promise((ok) => { release = ok; });
    s.db.prepare('UPDATE issues SET later = 1 - later WHERE number = 1').run(); await s.bump();
    const older = page.refresh();
    await s.call('/api/grok'); // the older one has been answered, but not delivered
    s.db.prepare('UPDATE issues SET open = 1 - open WHERE number = 2').run(); await s.bump();
    if (order === 'older last') { await page.refresh(true); const { rev } = page.base(); release(); await older; assert.equal(page.base().rev, rev); }
    else { const newer = page.refresh(true); release(); await older; await newer; }
    await upToDate(s, page);
  }
});

test('a connection dropped part way through an answer changes nothing, and the next answer is complete', async (t) => {
  const s = await site(t); seedIssues(s.db);
  let cutAfter;
  const page = tab((url, body) => s.call(url, body, { cutAfter }));
  cutAfter = 3000;
  await assert.rejects(page.refresh(true), /aborted|ECONNRESET/);
  assert.equal(page.base(), null);
  cutAfter = undefined;
  await page.refresh();
  const before = json(page.base());
  s.db.prepare('UPDATE issues SET later = 1 WHERE number < 20').run(); await s.bump();
  cutAfter = 1500;
  await assert.rejects(page.refresh(), /aborted|ECONNRESET/);
  assert.equal(json(page.base()), before);
  cutAfter = undefined;
  await upToDate(s, page);
  assert.equal(page.shown().issues.filter((i) => i.later).length, 19);
});

test('a new tab works with a server that only knows revs', async () => {
  let state = { rev: 5, issues: [{ id: 'a' }], jobs: [] }; const urls = [];
  const page = tab(async (url) => { urls.push(url); return url === `/api/state?rev=${state.rev}` ? { rev: state.rev, unchanged: true } : structuredClone(state); });
  await page.refresh(true); await page.refresh();
  state = { rev: 6, issues: [{ id: 'b' }], jobs: [] };
  await page.refresh(); await page.refresh(true);
  assert.deepEqual(urls, ['/api/state', '/api/state?rev=5', '/api/state?rev=5', '/api/state']);
  assert.equal(json(page.shown()), json(state));
});
