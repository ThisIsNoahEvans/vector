import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadDecide(callImpl) {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('const BATCH_LIMIT = 200;');
  const end = src.indexOf('\nconst approve =', start);
  assert.ok(start !== -1 && end !== -1, 'Could not locate decide() in public/app.js');
  const snippet = src.slice(start, end);

  const toasts = [];
  const applied = [];
  const picked = new Set();
  const pendingIds = new Set();
  const sandbox = {
    order: [],
    current: null,
    picked,
    pendingIds,
    drafts: new Map(),
    innerWidth: 1024,
    $: () => null,
    drawList() {},
    drawDetail() {},
    draw() {},
    open() {},
    refresh: async () => {},
    withBusy: (btn, text, run) => run(),
    toast(msg, opts) { toasts.push({ msg, opts }); },
    applyLocalDecision(path, ids, body) { applied.push({ path, ids: [...ids], body }); },
    call: callImpl,
  };
  vm.runInNewContext(`${snippet}\nthis.decide = decide; this.BATCH_LIMIT = BATCH_LIMIT;`, sandbox);
  return { ...sandbox, toasts, applied };
}

const makeIds = (n) => Array.from({ length: n }, (_, i) => `id-${i + 1}`);

test('decide sends a single request for 200 ids', async () => {
  const chunks = [];
  const env = loadDecide(async (path, body) => {
    chunks.push(body.ids);
    return { ok: true, failed: [] };
  });
  const ids = makeIds(200);
  env.order = [...ids];
  let undoIds;
  await env.decide(ids, '/api/approve', { pick: null, note: '' }, 'approved', (u) => { undoIds = u; });

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].length, 200);
  assert.equal(env.applied.length, 1);
  assert.equal(env.applied[0].ids.length, 200);
  assert.equal(env.picked.size, 0);
  assert.equal(env.toasts[0].msg, '200 issues approved');
  env.toasts[0].opts();
  assert.equal(undoIds.length, 200);
});

test('decide splits 201 ids into batches of 200 and 1', async () => {
  const chunks = [];
  const env = loadDecide(async (path, body) => {
    assert.ok(body.ids.length <= 200, `batch exceeded limit: ${body.ids.length}`);
    chunks.push(body.ids);
    return { ok: true, failed: [] };
  });
  const ids = makeIds(201);
  env.order = [...ids];
  await env.decide(ids, '/api/approve', { pick: null, note: '' }, 'approved', () => {});

  assert.deepEqual(chunks.map((c) => c.length), [200, 1]);
  assert.deepEqual(chunks.flat(), ids);
  assert.equal(env.applied[0].ids.length, 201);
  assert.equal(env.toasts[0].msg, '201 issues approved');
});

test('decide splits 400 ids into two batches of 200', async () => {
  const chunks = [];
  const env = loadDecide(async (path, body) => {
    assert.ok(body.ids.length <= 200);
    chunks.push(body.ids);
    return { ok: true, failed: [] };
  });
  const ids = makeIds(400);
  env.order = [...ids];
  await env.decide(ids, '/api/approve', { pick: null, note: '' }, 'approved', () => {});

  assert.deepEqual(chunks.map((c) => c.length), [200, 200]);
  assert.deepEqual(chunks.flat(), ids);
  assert.equal(env.applied[0].ids.length, 400);
  assert.equal(env.toasts[0].msg, '400 issues approved');
});

test('decide keeps failed ids selected and reports partial failures when a batch throws', async () => {
  const chunks = [];
  const env = loadDecide(async (path, body) => {
    chunks.push(body.ids);
    if (chunks.length === 2) throw new Error('Network error');
    return { ok: false, failed: [{ id: 'id-5', error: 'Already approved' }] };
  });
  const ids = makeIds(201);
  env.order = [...ids];
  for (const id of ids) {
    env.picked.add(id);
    env.drafts.set('note:' + id, 'Still needed if the request fails');
  }

  await env.decide(ids, '/api/approve', { pick: null, note: '' }, 'approved', () => {});

  assert.deepEqual(chunks.map((c) => c.length), [200, 1]);
  assert.equal(env.applied[0].ids.length, 199);
  assert.deepEqual([...env.picked].sort(), ['id-201', 'id-5']);
  assert.equal(env.pendingIds.size, 0);
  assert.deepEqual([...env.drafts.keys()].sort(), ['note:id-201', 'note:id-5']);
  assert.equal(env.toasts[0].opts.error, true);
  assert.match(env.toasts[0].msg, /199 approved\. 2 failed: Already approved/);
});
