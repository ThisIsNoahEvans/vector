import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function slice(from, to) {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  assert.ok(start !== -1 && end !== -1, `Could not find ${from} in public/app.js`);
  return src.slice(start, end);
}

/** The real lookups, applyLocalDecision() and the first line of draw(), over a state the test controls. */
function load() {
  const box = { S: null };
  vm.runInNewContext(`${slice('const repoName =', '\nconst facet')}
    ${slice('/* Lookups over S', '\nconst labels')}
    ${slice('function applyLocalDecision', '\nconst BATCH_LIMIT')}
    ${slice('function draw(fresh)', '  drawFrame();')}}
    Object.assign(this, { liveJob, repoLabel, applyLocalDecision, draw });`, box);
  return box;
}

const short = (r) => r.split('/')[1];
/** What the lookups replaced: a scan of the whole list each time. */
const oldLiveJob = (S, id) => S.jobs.find((j) => j.issue_id === id && !['done', 'cancelled'].includes(j.state));
const oldLabel = (S, k) => (S.issues.some((i) => i.repo !== k && short(i.repo) === short(k)) ? k : short(k));

function random(seed) {
  let s = seed;
  const next = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  return { int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}
const REPOS = ['a/app', 'b/app', 'a/site', 'b/site', 'a/tool', 'c/other'];
const STATES = ['queued', 'starting', 'running', 'waiting', 'needs_you', 'done', 'cancelled'];

test('lookups match a full scan through random refreshes, decisions, undo and in-place changes', () => {
  const steps = new Map();
  for (let seed = 1; seed <= 60; seed += 1) {
    const r = random(seed);
    const app = load();
    let n = 0;
    const issue = () => ({ id: `i${n += 1}`, repo: r.pick(REPOS), title: 't', url: 'u', later: false });
    const job = () => ({ id: `j${n += 1}`, issue_id: `i${1 + r.int(40)}`, state: r.pick(STATES) });
    const list = (make, max) => Array.from({ length: r.int(max) }, make);
    const ids = () => app.S.issues.filter(() => r.int(4) === 0).map((i) => i.id);
    app.S = { issues: list(issue, 25), jobs: list(job, 30) };
    let undo = null;
    const change = {
      refresh() { app.S = { issues: list(issue, 25), jobs: list(job, 30) }; app.draw(); },
      sameSizeRefresh() { app.S = { issues: app.S.issues.map(issue), jobs: app.S.jobs.map(job) }; app.draw(); },
      // No draw() before the check for these three: decide() reads straight after them.
      approve() { undo = app.S; app.S = structuredClone(app.S); app.applyLocalDecision('/api/approve', ids(), { pick: null }); },
      close() { undo = app.S; app.S = { ...app.S }; app.applyLocalDecision('/api/close', ids(), {}); },
      later() { app.applyLocalDecision('/api/later', ids(), { later: r.int(2) === 1 }); },
      undo() { if (undo) app.S = undo; undo = null; app.draw(); },
      // A partial reply merged into the same arrays, which neither identity nor length can show.
      jobInPlace() { const j = r.pick(app.S.jobs); if (j) j.state = r.pick(STATES); app.draw(); },
      swapJob() { if (app.S.jobs.length) app.S.jobs[r.int(app.S.jobs.length)] = job(); app.draw(); },
      swapIssue() { if (app.S.issues.length) app.S.issues[r.int(app.S.issues.length)] = issue(); app.draw(); },
    };
    for (let step = 0; step < 60; step += 1) {
      const name = r.pick(Object.keys(change));
      change[name]();
      steps.set(name, (steps.get(name) ?? 0) + 1);
      for (let id = 1; id <= n; id += 1) assert.equal(app.liveJob(`i${id}`), oldLiveJob(app.S, `i${id}`), `seed ${seed}, step ${step}, ${name}, i${id}`);
      for (const repo of [...REPOS, 'z/app', 'z/none']) assert.equal(app.repoLabel(repo), oldLabel(app.S, repo), `seed ${seed}, step ${step}, ${name}, ${repo}`);
    }
  }
  assert.equal(steps.size, 9);
});

test('approving the same issue twice adds one pending job', () => {
  const app = load();
  app.S = { issues: [{ id: 'i1', repo: 'a/app', title: 't', url: 'u' }], jobs: [] };
  app.applyLocalDecision('/api/approve', ['i1', 'i1'], {});
  assert.equal(app.S.jobs.length, 1);
  assert.equal(app.liveJob('i1').id, 'pending-i1');
});

function loadStore(limit) {
  const data = new Map();
  const localStorage = {
    getItem: (k) => data.get(k) ?? null,
    setItem(k, v) { if (v.length > limit) throw new Error('QuotaExceededError'); data.set(k, v); },
    removeItem: (k) => data.delete(k),
  };
  const box = { localStorage };
  vm.runInNewContext(`${slice('const store = {', '\nlet S = null;')}\nthis.store = store;`, box);
  return box.store;
}

test('a snapshot that no longer fits removes the older one', () => {
  const store = loadStore(20);
  store.set('state_cache', { rev: 1 });
  assert.equal(store.get('state_cache', null).rev, 1);
  store.set('state_cache', { rev: 2, issues: 'x'.repeat(50) });
  assert.equal(store.get('state_cache', null), null);
});

test('saved filters survive a write that does not fit', () => {
  const store = loadStore(20);
  store.set('filters', { group: 'can' });
  store.set('filters', { group: 'x'.repeat(50) });
  assert.equal(store.get('filters', null).group, 'can');
});

test('blocked storage does not stop the page', () => {
  const box = { localStorage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } } };
  vm.runInNewContext(`${slice('const store = {', '\nlet S = null;')}\nthis.store = store;`, box);
  box.store.set('state_cache', {});
  assert.equal(box.store.get('state_cache', 'none'), 'none');
});
