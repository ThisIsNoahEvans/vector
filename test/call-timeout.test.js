import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { brotliCompressSync } from 'node:zlib';

const LIMIT = 400;
const GAP = 100;
const DATA = { text: 'Zażółć 🎒 '.repeat(4000), n: 7 };

function loadCall(base, { cap = 120_000, streaming = true } = {}) {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('const GET_CAP =');
  const end = src.indexOf('\nasync function withBusy', start);
  assert.ok(start !== -1 && end !== -1, 'Could not locate call() in public/app.js');
  const code = src.slice(start, end).replace('120_000', String(cap));
  const location = { href: '' };
  const fetchImpl = async (path, init) => {
    const res = await fetch(base + path, init);
    return streaming ? res : { status: res.status, ok: res.ok, json: () => res.json() };
  };
  const call = new Function('fetch', 'location', 'navigator', 'updateNetBar', `let activeCalls = 0;\n${code}\nreturn call;`)(fetchImpl, location, { onLine: true }, () => {});
  return { call, location };
}

/** Sends `body` in `parts` pieces, GAP ms apart. `until` stops early; `drop` then cuts the connection. */
async function serve(t, { status = 200, headers = {}, body = JSON.stringify(DATA), parts = 1, until = parts, drop = false, silent = false } = {}) {
  const buf = Buffer.from(body);
  const size = Math.ceil(buf.length / parts);
  const server = http.createServer((req, res) => {
    req.resume();
    if (silent) return;
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    let i = 0;
    const next = () => {
      if (res.destroyed) return;
      if (i === until) {
        if (drop) res.destroy();
        else if (until === parts) res.end();
        return;
      }
      res.write(buf.subarray(i * size, (i + 1) * size));
      i += 1;
      setTimeout(next, i === until && !drop ? 0 : GAP);
    };
    next();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

const timedOut = (e) => e.timedOut === true && e.message === 'Request timed out — poor connection?';
async function timed(promise, check) {
  const t0 = performance.now();
  await assert.rejects(promise, check);
  return performance.now() - t0;
}

test('a GET that keeps delivering finishes after its limit has passed', async (t) => {
  const { call } = loadCall(await serve(t, { parts: 9 }));
  const t0 = performance.now();
  assert.deepEqual(await call('/x', null, { timeout: LIMIT }), DATA);
  assert.ok(performance.now() - t0 > LIMIT);
});

test('a slow compressed GET is decoded, including characters split between chunks', async (t) => {
  const varied = { ...DATA, noise: randomBytes(100_000).toString('hex') }; // repetitive text would sit in the decoder until the end
  const { call } = loadCall(await serve(t, { body: brotliCompressSync(JSON.stringify(varied)), headers: { 'content-encoding': 'br' }, parts: 7 }));
  assert.deepEqual(await call('/x', null, { timeout: LIMIT }), varied);
  const plain = loadCall(await serve(t, { body: JSON.stringify({ a: 'é🎒' }), parts: 14 }));
  assert.deepEqual(await plain.call('/x', null, { timeout: LIMIT }), { a: 'é🎒' });
});

test('a stall before the headers fails at the limit', async (t) => {
  const { call } = loadCall(await serve(t, { silent: true }));
  const ms = await timed(call('/x', null, { timeout: LIMIT }), timedOut);
  assert.ok(ms >= LIMIT - 20 && ms < LIMIT * 2, `${ms} ms`);
});

test('a stall in the body fails one limit after the last bytes', async (t) => {
  const { call } = loadCall(await serve(t, { parts: 9, until: 3 }));
  const ms = await timed(call('/x', null, { timeout: LIMIT }), timedOut);
  assert.ok(ms >= LIMIT + GAP && ms < LIMIT * 3, `${ms} ms`);
});

test('a GET that only trickles stops at the overall cap', async (t) => {
  const { call } = loadCall(await serve(t, { parts: 60 }), { cap: 700 });
  const ms = await timed(call('/x', null, { timeout: LIMIT }), timedOut);
  assert.ok(ms >= 680 && ms < 1500, `${ms} ms`);
});

test('a dropped download fails at once with the same message as before', async (t) => {
  const { call } = loadCall(await serve(t, { parts: 9, until: 2, drop: true }));
  const ms = await timed(call('/x', null, { timeout: 5000 }), { message: 'Invalid response from server' });
  assert.ok(ms < 2000, `${ms} ms`);
});

test('cancelling works before the headers and during the body, and is not a timeout', async (t) => {
  const waiting = loadCall(await serve(t, { silent: true }));
  const a = new AbortController();
  setTimeout(() => a.abort(), 100);
  await assert.rejects(waiting.call('/x', null, { timeout: 5000, signal: a.signal }), (e) => e.name === 'AbortError' && !e.timedOut);
  const loading = loadCall(await serve(t, { parts: 40 }));
  const b = new AbortController();
  setTimeout(() => b.abort(), 250);
  const ms = await timed(loading.call('/x', null, { timeout: 5000, signal: b.signal }), (e) => !e.timedOut);
  assert.ok(ms < 2000, `${ms} ms`);
});

test('error responses keep their messages', async (t) => {
  const json = loadCall(await serve(t, { status: 500, body: '{"error":"Broken"}' }));
  await assert.rejects(json.call('/x'), { message: 'Broken' });
  const html = loadCall(await serve(t, { status: 502, body: '<h1>Bad gateway</h1>' }));
  await assert.rejects(html.call('/x'), { message: 'Server returned 502' });
  const bad = loadCall(await serve(t, { body: 'nope' }));
  await assert.rejects(bad.call('/x'), { message: 'Invalid response from server' });
  const out = loadCall(await serve(t, { status: 401, body: '{}' }));
  await assert.rejects(out.call('/x'), { message: 'Signed out' });
  assert.equal(out.location.href, '/login');
});

test('writes, and browsers without streaming, still have one limit for the whole request', async (t) => {
  const base = await serve(t, { parts: 9 });
  const post = await timed(loadCall(base).call('/x', { id: 1 }, { timeout: LIMIT }), timedOut);
  assert.ok(post < LIMIT * 2, `${post} ms`);
  const old = await timed(loadCall(base, { streaming: false }).call('/x', null, { timeout: LIMIT }), timedOut);
  assert.ok(old < LIMIT * 2, `${old} ms`);
  const quick = await serve(t);
  assert.deepEqual(await loadCall(quick, { streaming: false }).call('/x'), DATA);
});
