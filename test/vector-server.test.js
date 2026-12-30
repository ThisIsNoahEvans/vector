import { createAttention } from '../lib/attention.js';
import { openDb } from '../lib/db.js';
import { createWorkTools } from '../lib/work-tools.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { pair, readConfig } from '../monitor/src/transport/companion.js';
import { hostOverview } from '../lib/hosts.js';

test('stale PCs carry last readings but never count as active, and missing differs from zero', () => {
  const pc = { id: 'c-1', status: 'stale', cpu: 0, threads: [{ state: 'running' }] };
  const { hosts } = hostOverview({ pcs: [pc] });
  assert.equal(hosts[0].threads, null);
  assert.equal(hosts[0].memory, null);
  assert.equal(hosts[0].cpu, 0);
  assert.deepEqual(hosts[0].problems, ['Reports overdue']);
});

test('a fresh hub works without T3 and accepts only paired reports and owner changes', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vector-test-'));
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const port = free.address().port;
  await new Promise((resolve) => free.close(resolve));
  const host = 'http://127.0.0.1:' + port;
  const hub = spawn(process.execPath, ['server.js'], { cwd: join(import.meta.dirname, '..'),
    env: { PATH: process.env.PATH, HOME: dir, PORT: String(port), NO_BACKGROUND: '1', VECTOR_GATEWAY: 'bots.example.org',
      T3CODE_HOME: join(dir, 't3'), DATA_DIR: dir, APM_HISTORY: 'off' } });
  t.after(async () => {
    if (hub.exitCode === null && !hub.signalCode) { hub.kill(); await once(hub, 'exit'); }
    rmSync(dir, { recursive: true, force: true });
  });
  let errors = '';
  hub.stderr.on('data', (s) => { errors += s; });
  for await (const chunk of hub.stdout) {
    if (chunk.toString().includes(host)) break;
  }
  assert.equal(hub.exitCode, null, errors);
  const request = (path, data, headers = {}) => fetch(host + path, { method: data ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', origin: host, ...headers }, body: JSON.stringify(data) });
  const overview = () => request('/api/overview').then((r) => r.json());
  const gatewayGet = (path, proto) => new Promise((resolve, reject) => {
    const req = httpRequest(host + path, { headers: { host: 'bots.example.org', 'x-forwarded-proto': proto } },
      (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await gatewayGet('/api/state', 'https'), 404);
  assert.equal(await gatewayGet('/vector-collector.zip', 'https'), 404);
  assert.equal(await gatewayGet('/api/companion/commands', 'http'), 403);
  assert.equal(await gatewayGet('/api/companion/commands', 'https'), 401);
  assert.equal(await gatewayGet('/mcp', 'https'), 405);
  const shell = await (await request('/')).text();
  assert.match(shell, /id="telemetry"/);
  assert.doesNotMatch(shell, /<iframe|id="hero-grid"/);
  for (const path of ['/inspect', '/inspect/', '/inspect/index.html']) {
    assert.equal(await (await request(path)).text(), shell, path);
  }
  const panels = await (await request('/inspect/panels.html')).text();
  assert.match(panels, /id="hero-grid"/);
  assert.doesNotMatch(panels, /<html|<body|<iframe|<script/);
  for (const path of ['/startup.js', '/shell.js', '/infrastructure.css', '/inspect/style.css', '/inspect/prefs.js']) {
    assert.equal((await request(path)).status, 200, path);
    assert.equal(await gatewayGet(path, 'https'), 404, path);
  }
  const login = await (await request('/login')).text();
  assert.match(login, /class="vector sign-in"/);
  assert.doesNotMatch(login, /id="problem"/);
  const first = await overview();
  assert.equal(first.t3Installed, false);
  assert.equal(first.hosts[0].id, 'local');
  assert.equal((await request('/api/auth/pair', {}, { origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await request('/api/companion/report', {})).status, 401);
  const pairing = await (await request('/api/auth/pair', { label: 'Desk' })).json();
  const client = join(dir, 'client');
  const { pcId } = await pair({ dir: client, host, code: pairing.code });
  await assert.rejects(pair({ dir: client, host, code: pairing.code }), /wrong, used or expired/);
  const identity = { authorization: 'Bearer ' + readConfig(client).token };
  assert.equal((await request('/api/state', undefined, identity)).status, 403);
  assert.equal((await request('/vector-collector.zip', undefined, identity)).status, 403);
  const report = () => request('/api/companion/report', { pc: { hostname: 'worker', cpu: 32, threads: [] } }, identity);
  assert.equal((await report()).status, 200);
  let desk;
  for (let i = 0; i < 32 && !desk; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    desk = (await overview()).hosts.find((pc) => pc.id === pcId && pc.status === 'online');
  }
  assert.equal(desk?.cpu, 32);
  assert.equal(desk.name, 'Desk');
  const key = readFileSync(join(dir, 'grok-key'), 'utf8').trim();
  const bot = { authorization: 'Bearer ' + key };
  const rpc = (method, params) => request('/mcp', { jsonrpc: '2.0', id: 1, method, params }, bot).then((r) => r.json());
  const tools = (await rpc('tools/list', {})).result.tools;
  assert.deepEqual(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name), ['answer']);
  assert.equal((await rpc('tools/list', null)).error.code, -32602);
  const list = tools.map((t) => t.name);
  for (const name of ['overview', 'list_issues', 'answer', 'progress', 'list_machines', 'alerts', 'metric_history', 'github_runners']) assert.ok(list.includes(name), name);
  for (const name of ['approve', 'redeem_limit_reset', 'close']) {
    assert.ok(!list.includes(name));
    assert.equal((await rpc('tools/call', { name })).error.code, -32602);
  }
  const machines = await rpc('tools/call', { name: 'list_machines' });
  assert.ok(machines.result.content[0].text.includes(pcId));
  assert.equal((await rpc('tools/call', { name: 'list_issues', arguments: { offset: -1 } })).error.code, -32602);
  assert.equal((await request('/api/approve', {}, bot)).status, 403);
  assert.equal((await request('/api/auth/pair', {}, bot)).status, 403);
  assert.equal((await request('/api/auth/companions/revoke', { id: pcId })).status, 200);
  assert.equal((await report()).status, 401);
});

test('alert outbox ignores historical and covered events and survives failed delivery and restart', async () => {
  const db = openDb(':memory:');
  const events = createAttention(db, 100);
  const local = { key: 'disk:/', at: 102, category: 'storage', title: 'Low disk space', payload: 'private' };
  const offline = { id: 'offline:1', pcId: 'c-1', at: 104, category: 'offline', title: 'Connection lost' };
  events.record([local, { ...local, at: 99 }], [offline, { ...offline, id: 'duplicate', status: 'covered' }]);
  await assert.rejects(events.flush(async () => { throw new Error('retry'); }));
  const next = createAttention(db, 105);
  const sent = [];
  await next.flush(async (batch) => sent.push(batch));
  events.record([local], [offline]);
  await next.flush(async (batch) => sent.push(batch));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].events.map((e) => e.title), ['Low disk space', 'Connection lost']);
  assert.doesNotMatch(JSON.stringify(sent), /private/);
  db.close();
});

test('MCP searches synced issues and only exposes selected job fields', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO issues(id,repo,number,data,hash) VALUES('a/b#1','a/b',1,?,'h')").run(JSON.stringify({ title: 'Fix the leak', body: 'Steps', comments: ['internal'] }));
  const work = createWorkTools(db, { live: () => [{ issue_id: 'a/b#1', id: 2, note: 'internal', state: 'running' }] });
  assert.equal(work.list_issues({ repo: 'a/b', query: 'leak', queue: 'approved' }).issues.length, 1);
  assert.equal(work.list_issues({ queue: 'review' }).total, 0);
  const issue = work.issue_details({ issue: 'a/b#1' });
  assert.equal(issue.job.state, 'running');
  assert.doesNotMatch(JSON.stringify(issue), /internal/);
  db.close();
});
