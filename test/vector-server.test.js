import { test } from 'node:test';
import assert from 'node:assert/strict';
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
    env: { PATH: process.env.PATH, HOME: dir, PORT: String(port), NO_BACKGROUND: '1',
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
  assert.equal((await request('/api/approve', {}, bot)).status, 403);
  assert.equal((await request('/api/auth/pair', {}, bot)).status, 403);
  assert.equal((await request('/api/auth/companions/revoke', { id: pcId })).status, 200);
  assert.equal((await report()).status, 401);
});
