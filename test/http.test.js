import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { pickEncoding, etagMatches, sendResponse, sendStatic } from '../lib/http.js';

function fakeRes() {
  return {
    code: null,
    headers: {},
    body: null,
    writeHead(code, headers) { this.code = code; this.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])); },
    end(buf) { this.body = buf ?? null; },
  };
}

test('pickEncoding prefers br over gzip and skips non-compressible types', () => {
  assert.equal(pickEncoding('gzip, deflate, br', 'application/json'), 'br');
  assert.equal(pickEncoding('gzip, deflate', 'text/css; charset=utf-8'), 'gzip');
  assert.equal(pickEncoding('br, gzip', 'font/woff2'), null);
  assert.equal(pickEncoding('', 'application/json'), null);
});

test('pickEncoding never uses a refused encoding and follows the client\'s preference', () => {
  for (const [accept, want] of [
    ['br;q=0, gzip', 'gzip'], ['br; q=0.000, gzip; q=0', null], ['BR;Q=0, GZIP', 'gzip'], ['gzip;q=0', null],
    ['br;q=0.4, gzip;q=0.8', 'gzip'], ['br;q=0.8, gzip;q=0.8', 'br'],
    ['*', 'br'], ['br;q=0, *', 'gzip'], ['gzip, *;q=0', 'gzip'], ['*;q=0', null],
    ['identity, gzip;q=0.5', null], ['identity;q=0.5, gzip', 'gzip'],
    ['br;q=oops', null], ['x-br, deflate', null], [undefined, null],
  ]) assert.equal(pickEncoding(accept, 'application/json'), want, String(accept));
});

test('a refused encoding is not used for JSON or files, even after another client was sent it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.js');
  writeFileSync(path, 'export const a = 1;\n'.repeat(100));
  const get = (accept) => {
    const [json, file] = [fakeRes(), fakeRes()];
    sendResponse({ headers: { 'accept-encoding': accept } }, json, 200, { text: 'x'.repeat(2000) });
    sendStatic({ headers: { 'accept-encoding': accept } }, file, path, 'text/javascript');
    return [json, file].map((r) => r.headers['content-encoding']);
  };
  assert.deepEqual(get('br, gzip'), ['br', 'br']);
  assert.deepEqual(get('br;q=0, gzip'), ['gzip', 'gzip']);
  assert.deepEqual(get('br;q=0, gzip;q=0'), [undefined, undefined]);
});

test('sendResponse compresses large JSON responses and leaves tiny ones plain', () => {
  const small = fakeRes();
  sendResponse({ headers: { 'accept-encoding': 'br, gzip' } }, small, 200, { rev: 1, unchanged: true });
  assert.equal(small.code, 200);
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.headers.vary, 'Accept-Encoding');

  const bigData = { items: Array.from({ length: 40 }, (_, i) => ({ id: i, title: `Issue number ${i} with description` })) };
  const brRes = fakeRes();
  sendResponse({ headers: { 'accept-encoding': 'gzip, br' } }, brRes, 200, bigData);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.deepEqual(JSON.parse(brotliDecompressSync(brRes.body).toString('utf8')), bigData);

  const gzRes = fakeRes();
  sendResponse({ headers: { 'accept-encoding': 'gzip' } }, gzRes, 200, bigData);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(gunzipSync(gzRes.body).toString('utf8')), bigData);
});

test('sendStatic sets ETag, handles 304 Not Modified, and caches fonts immutably', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-http-'));
  try {
    const jsPath = join(dir, 'app.js');
    const jsBody = 'export const msg = "hello world";\n'.repeat(40);
    writeFileSync(jsPath, jsBody);

    const r1 = fakeRes();
    sendStatic({ headers: { 'accept-encoding': 'gzip' } }, r1, jsPath, 'text/javascript; charset=utf-8');
    assert.equal(r1.code, 200);
    assert.equal(r1.headers['cache-control'], 'no-cache');
    assert.equal(r1.headers['content-encoding'], 'gzip');
    assert.ok(r1.headers.etag);
    assert.equal(gunzipSync(r1.body).toString('utf8'), jsBody);

    const r2 = fakeRes();
    sendStatic({ headers: { 'if-none-match': `W/${r1.headers.etag}`, 'accept-encoding': 'gzip' } }, r2, jsPath, 'text/javascript; charset=utf-8');
    assert.equal(r2.code, 304);
    assert.equal(r2.body, null);

    const fontPath = join(dir, 'font.woff2');
    writeFileSync(fontPath, Buffer.alloc(1024, 7));
    const rf = fakeRes();
    sendStatic({ headers: { 'accept-encoding': 'br, gzip' } }, rf, fontPath, 'font/woff2', { immutable: true });
    assert.equal(rf.code, 200);
    assert.equal(rf.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(rf.headers['content-encoding'], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('etagMatches handles wildcards, weak tags, and lists', () => {
  assert.equal(etagMatches('"abc"', '"abc"'), true);
  assert.equal(etagMatches('W/"abc"', '"abc"'), true);
  assert.equal(etagMatches('"def", "abc"', '"abc"'), true);
  assert.equal(etagMatches('*', '"abc"'), true);
  assert.equal(etagMatches('"def"', '"abc"'), false);
});

test('refusing identity also applies to tiny responses and cached files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tiny.js');
  writeFileSync(path, 'true');
  for (const accept of ['gzip', 'gzip, identity;q=0', '*;q=0']) {
    const req = { headers: { 'accept-encoding': accept } };
    const json = fakeRes(), file = fakeRes();
    sendResponse(req, json, 200, true);
    sendStatic(req, file, path, 'text/javascript');
    for (const r of [json, file]) {
      if (accept === '*;q=0') assert.equal(r.code, 406);
      else if (accept === 'gzip') assert.equal(r.body.toString(), 'true');
      else assert.equal(gunzipSync(r.body).toString(), 'true');
    }
  }
});
