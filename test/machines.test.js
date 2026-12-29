import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { capacity, memoryFrom, rankMachines, remoteAccounts, createMachines } from '../lib/machines.js';
import { createMcp } from '../lib/mcp.js';
import { choose, resolvePick } from '../lib/routing.js';

const machine = (over) => ({ id: over.id, label: over.id, reachable: true, os: 'linux', kind: 'desktop', accounts: [{}], running: 0, load: {}, projects: new Map([['a/b', { root: '/dev/b' }]]), ...over });
const rank = (list, over) => rankMachines(list, { repo: 'A/b', ...over });

test('only machines that answer and have the project qualify, with the reason shown', () => {
  const r = rank([machine({ id: 'off', reachable: false }), machine({ id: 'empty', projects: new Map() }), machine({ id: 'signedout', accounts: [] }), machine({ id: 'good' })]);
  assert.deepEqual(r.map((m) => [m.id, m.ok]), [['good', true], ['off', false], ['empty', false], ['signedout', false]]);
  assert.equal(r.find((m) => m.id === 'empty').reasons[0], 'does not have this project');
});
test('an always-on machine wins a tie but yields to a less busy laptop', () => {
  const laptop = machine({ id: 'laptop', kind: 'laptop' });
  assert.equal(rank([laptop, machine({ id: 'pc' })])[0].id, 'pc');
  const jobs = [1, 2, 3].map(() => ({ state: 'running', pick: { env: 'pc' } }));
  assert.equal(rank([laptop, machine({ id: 'pc' })], { jobs })[0].id, 'laptop');
  assert.equal(rank([laptop, machine({ id: 'pc', load: { memoryAvailableGb: 1 } })])[0].id, 'laptop');
});
test('automatic starts spread across machines within a batch despite different memory ceilings', () => {
  const list = [
    machine({ id: 'pc', local: true, load: { memoryAvailableGb: 32 } }),
    machine({ id: 'book', kind: 'laptop', load: { memoryAvailableGb: 4.1 } }),
    machine({ id: 'mac', kind: 'laptop', load: { memoryAvailableGb: 8 } }),
  ];
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    const [next] = rank(list, { jobs });
    jobs.push({ state: 'starting', pick: { env: next.id } });
    if (i === 2 || i === 5) {
      for (const m of list) assert.equal(jobs.filter((j) => j.pick.env === m.id).length, jobs.length / 3);
    }
  }
});

test('a settling machine yields even when it has fewer jobs', () => {
  const list = [machine({ id: 'pc', local: true, load: { pressure: { cpu: 'elevated' } } }), machine({ id: 'book', kind: 'laptop' })];
  const jobs = ['pc', 'book', 'book'].map((env) => ({ state: 'running', pick: { env } }));
  assert.equal(rank(list, { jobs })[0].id, 'book');
});

test('a machine takes agents in steps, within its memory, its health and the limit set for it', () => {
  const load = { memoryAvailableGb: 16, memoryTotalGb: 32, diskFreeGb: 50, cpuUsedPercent: 10, pressure: { memory: 'none', disk: 'elevated' } };
  const at = (over, opts) => capacity(machine({ id: 'pc', load: { ...load, ...over } }), opts);
  const jobs = (n, started_at) => Array.from({ length: n }, () => ({ state: 'running', started_at, pick: { env: 'pc' } }));
  assert.deepEqual([at({}).room, at({}).ceiling], [5, 17]);
  assert.equal(at({}, { jobs: jobs(5, Date.now()) }).room, 0); // settling
  assert.equal(at({}, { jobs: jobs(5, 0) }).room, 5);
  assert.equal(at({ memoryAvailableGb: 4.7 }).room, 2);
  for (const bad of [{ memoryAvailableGb: 3 }, { diskFreeGb: 9 }, { cpuUsedPercent: 95 }, { pressure: { memory: 'elevated' } }]) assert.equal(at(bad).room, 0);
  assert.equal(at({ pressure: { io: 'elevated' } }).room, 1); // slowed, not stopped
  assert.equal(at({ pressure: { io: 'critical' } }).room, 0);
  assert.match(at({}, { jobs: jobs(3, 0), limit: 3 }).why, /your limit of 3/);
  assert.equal(at({ memoryAvailableGb: 4.7 }, { limit: 40 }).room, 2); // a limit never adds room
});
test('full swap slows new agents and doubles the memory kept free, without stopping them', () => {
  const at = (over) => capacity(machine({ id: 'pc', load: { memoryAvailableGb: 16, memoryTotalGb: 32, ...over } }));
  assert.deepEqual([at({ swapFreePercent: 50 }).room, at({ swapFreePercent: 50 }).ceiling], [5, 17]);
  assert.deepEqual([at({ swapFreePercent: 1 }).room, at({ swapFreePercent: 1 }).ceiling], [1, 12]);
  assert.equal(at({ swapFreePercent: 1, memoryAvailableGb: 6 }).why, 'not enough free memory');
  assert.equal(at({ swapFreePercent: undefined }).room, 5); // no swap, or a machine that does not report it
});
test('CI jobs that have just started hold memory before their use shows, up to a limit', () => {
  const at = (ciJobs, memoryAvailableGb = 13) => capacity(machine({ id: 'pc', load: { memoryAvailableGb, memoryTotalGb: 32, ciJobs } }));
  const ceilings = [0, 4, 8, 12, 500].map((n) => at(n).ceiling);
  assert.deepEqual(ceilings, [13, 9, 5, 5, 5]); // a burst lowers it, and never past the 6 GB held in all
  assert.deepEqual([at(8, 9).room, at(8, 9).why], [0, 'holding memory for CI jobs that just started']);
  assert.equal(at(8, 3).why, 'not enough free memory'); // it was short without them
  for (const bad of [undefined, null, NaN, -5]) assert.deepEqual(at(bad), at(0));
});
test('CI starts are read for this PC with and without an answer from T3', async () => {
  for (const connected of [false, true]) {
    const call = async (name) => (name === 't3_environment_links' ? { links: [] } : name === 't3_environment_read'
      ? { label: 'pc', platform: { os: 'linux', machine: 'desktop' }, machine: { memoryAvailableGb: 14, memoryTotalGb: 32, diskFreeGb: 40 } } : { total: 0 });
    const machines = createMachines({ localId: 'pc', mcp: { connected: () => connected, call }, onChange() {}, ciStarts: async () => 3 });
    await machines.refresh();
    assert.equal(machines.get('pc').load.ciJobs, 3);
  }
});
test('memory figures come from the kernel, and a stall is told apart from a busy hour', () => {
  const info = 'MemTotal:       32000000 kB\nMemAvailable:   11000000 kB\nSwapCached:  5 kB\nSwapTotal:      16000000 kB\nSwapFree:         160000 kB\n';
  const psi = (a, b) => `some avg10=99.00 avg60=99.00 avg300=9.00 total=1\nfull avg10=${a} avg60=${b} avg300=0.00 total=1\n`;
  assert.deepEqual(memoryFrom(info, psi('3.80', '2.40')), { memoryAvailableGb: 11, swapFreePercent: 1, memoryStalled: false });
  assert.equal(memoryFrom(info, psi('2.00', '53.69')).memoryStalled, true);
  assert.equal(memoryFrom(info, psi('12.00', '1.00')).memoryStalled, true);
  assert.equal(memoryFrom(info).memoryStalled, false);
  assert.equal(memoryFrom('MemAvailable: 1000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n').swapFreePercent, undefined);
});
test('work moves to another machine when the best one is full, unless it needs that one', () => {
  const full = { memoryAvailableGb: 6, memoryTotalGb: 32, diskFreeGb: 5 };
  const list = [machine({ id: 'pc', load: full }), machine({ id: 'mac', kind: 'laptop', os: 'macos' })];
  assert.equal(rank(list)[0].id, 'mac');
  assert.equal(rank(list, { needsOs: 'linux' })[0].id, 'pc');
});
test('work that needs Windows goes there when it can', () => {
  const list = [machine({ id: 'pc' }), machine({ id: 'win', os: 'windows', kind: 'laptop' })];
  assert.equal(rank(list, { needsOs: 'windows' })[0].id, 'win');
  const [wrong] = rank([list[0]], { needsOs: 'windows' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reasons.join(), /requires Windows/);
});
test('only configured backups give way to the main machine when idle', (t) => {
  const before = process.env.VECTOR_BACKUP_HOSTS;
  t.after(() => { if (before === undefined) delete process.env.VECTOR_BACKUP_HOSTS; else process.env.VECTOR_BACKUP_HOSTS = before; });
  const main = machine({ id: 'main', label: 'MacBook Pro', os: 'macos', kind: 'laptop' });
  const spare = machine({ id: 'spare', label: 'My MacBook Pro (2)', os: 'macos', kind: 'laptop' });
  const list = [spare, main, machine({ id: 'pc' })];
  const jobs = [{ state: 'running', pick: { env: 'main' } }];
  const options = { jobs, needsOs: 'macos' };
  delete process.env.VECTOR_BACKUP_HOSTS;
  assert.equal(rank(list, options)[0].id, 'spare');
  process.env.VECTOR_BACKUP_HOSTS = 'secondary, macbook pro (2)';
  assert.equal(rank(list, options)[0].id, 'main');
  assert.equal(rank(list, { ...options, limits: { main: 1 } })[0].id, 'spare');
  main.reachable = false;
  assert.equal(rank(list, options)[0].id, 'spare');
  assert.equal(rank(list)[0].id, 'pc');
});
test('remote accounts drop signed-out ones and borrow limits by name', () => {
  const p = (id, name, ok) => ({ providerInstanceId: id, driverKind: 'claudeAgent', displayName: name, canRunChildTask: ok, models: [{ id: 'claude-opus-5-6', options: [{ id: 'ultracode', values: [true] }, { id: 'effort', values: ['low', 'high'], default: 'low' }] }] });
  const got = remoteAccounts([p('claude2', 'Claude 2', true), p('x', 'Claude 1', false)], [{ driver: 'claudeAgent', label: 'Claude 2', weeklyUsedPct: 24 }]);
  assert.equal(got.length, 1); assert.equal(got[0].weeklyUsedPct, 24);
  assert.deepEqual(resolvePick(got, { account: 'claude2', model: 'claude-opus-5-6', effort: 'high' }).selection, { instanceId: 'claude2', model: 'claude-opus-5-6', options: { effort: 'high' } });
});
test('a machine with only weaker models is passed over, but a fixed machine is kept', async () => {
  const e = { id: 'effort', values: ['medium', 'high'] };
  const accs = { weak: [{ id: 'c', driver: 'claudeAgent', models: [{ id: 'claude-sonnet-5-6', effort: e }] }], strong: [{ id: 'c', driver: 'claudeAgent', models: [{ id: 'claude-opus-5-6', effort: e }] }] };
  const ranking = [{ id: 'weak', ok: true }, { id: 'strong', ok: true }, { id: 'none', ok: false, reasons: ['not answering'] }];
  assert.equal((await choose(ranking, (id) => accs[id], { c: 9 })).env, 'strong');
  assert.equal((await choose(ranking, (id) => accs[id], { c: 9, env: 'weak' })).weaker, true);
  await assert.rejects(choose(ranking, (id) => accs[id], { c: 9, env: 'none' }), /not answering/);
});
test('a machine with the account the owner put first is preferred, but not when it is full', async () => {
  const effort = { id: 'effort', values: ['medium', 'high'] };
  const claude = (label) => ({ id: `id-${label}`, label, driver: 'claudeAgent', models: [{ id: 'claude-opus-5-6', effort }] });
  const accs = { pc: [claude('Claude 1')], mac: [claude('Claude 1'), claude('Claude 2')] };
  const priority = [{ driver: 'claudeAgent', label: 'Claude 2', until: null }];
  const go = (macReady, over) => choose([{ id: 'pc', ok: true, ready: true }, { id: 'mac', ok: true, ready: macReady }], (id) => accs[id], { c: 9, priority, ...over });
  const got = await go(true);
  assert.deepEqual([got.env, got.ranked[0].account], ['mac', 'id-Claude 2']);
  assert.equal((await go(true, { priority: [] })).env, 'pc');
  assert.equal((await go(false)).env, 'pc');
  assert.equal((await go(true, { env: 'pc' })).env, 'pc');
});

test('sign-in, a forgotten session, a remote launch and an ended sign-in', async (t) => {
  const seen = [];
  let sessions = 0; let live = null; let allow = true; let challenge;
  const srv = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const json = (code, o, h = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
    if (req.url === '/oauth/mcp/register') return json(201, { client_id: 'cid' });
    if (req.url === '/oauth/mcp/token') {
      const f = new URLSearchParams(body);
      return createHash('sha256').update(f.get('code_verifier')).digest('base64url') === challenge ? json(200, { access_token: 'tok', expires_in: 3600 }) : json(400, {});
    }
    if (!allow || req.headers.authorization !== 'Bearer tok') return json(401, {});
    const m = JSON.parse(body);
    if (m.method === 'initialize') { live = `s${++sessions}`; return json(200, { jsonrpc: '2.0', id: m.id, result: {} }, { 'mcp-session-id': live }); }
    if (req.headers['mcp-session-id'] !== live) return json(404, {});
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    seen.push(m.params);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{"threadId":"mcp:t 1"}' }] } })}\n\n`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'access.json');
  const mcp = createMcp({ file });
  assert.equal(mcp.connected(), false);
  const url = new URL(await mcp.begin(base, 'http://127.0.0.1:1/t3/callback'));
  challenge = url.searchParams.get('code_challenge');
  await assert.rejects(mcp.finish(new URLSearchParams({ code: 'x', state: 'forged' })), /expired/);
  await mcp.finish(new URLSearchParams({ code: 'x', state: url.searchParams.get('state') }));
  assert.equal(createMcp({ file }).connected(), true);

  const machines = createMachines({ localId: 'pc', mcp, onChange() {} });
  const go = () => machines.start({ env: 'far', project: { projectId: 'p1' }, jobId: 7, title: 'T', prompt: 'P', base: 'main', branch: 'issue-1', pick: { selection: { instanceId: 'c', model: 'm' } } });
  assert.equal((await go()).link, 'https://app.t3.codes/threads/far/mcp%3At%201');
  assert.deepEqual(seen[0], { name: 't3_thread_launch', arguments: { environmentId: 'far', projectId: 'p1', title: 'T', message: 'P', modelSelection: { instanceId: 'c', model: 'm' }, runtimeMode: 'full-access',
    workspaceStrategy: { type: 'worktree', baseRef: 'origin/main', branch: 'issue-1', startFromOrigin: true }, clientRequestId: 'issue-triage-7' } });
  live = 'restarted'; // T3 restarted: the client must open a new session and ask once more
  await go();
  assert.equal(sessions, 2); assert.equal(seen.length, 2);
  allow = false;
  await assert.rejects(go(), /Connect again/);
  assert.equal(mcp.connected(), false);
});
