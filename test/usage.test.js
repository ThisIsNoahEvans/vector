import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'triage-usage-'));
after(() => rmSync(home, { recursive: true, force: true }));
for (const d of ['userdata', 'caches', 'one', 'two']) mkdirSync(join(home, d));
process.env.T3CODE_HOME = home; // read when the module loads
const write = (path, data) => writeFileSync(join(home, path), JSON.stringify(data));

/** Codex accounts, each with its own home, and what the live lookup says for each. No real request is made. */
let copy = 0;
let asked;
let used;
beforeEach(async (t) => {
  asked = [];
  used = {};
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    const id = headers['chatgpt-account-id'];
    asked.push(id);
    if (used[id] === undefined) return { ok: false, status: 500 };
    return { ok: true, json: async () => ({ rate_limit: { secondary_window: { used_percent: used[id], reset_at: Date.now() / 1000 + 86400, limit_window_seconds: 604800 } } }) };
  });
  t.mock.method(console, 'warn', () => {});
});
const signIn = (dir, id) => write(`${dir}/auth.json`, { tokens: { access_token: 'fake', account_id: id } });
const configure = (accounts) => {
  write('userdata/settings.json', { providerInstances: Object.fromEntries(accounts.map(({ id, usageLimits, ...cfg }) => {
    write(`caches/${id}.json`, { models: [], usageLimits });
    return [id, { driver: 'codex', config: { homePath: join(home, id) }, ...cfg }];
  })) });
};
/** A fresh copy of the module, so no test sees another's cache. */
const load = async () => (await import(`../lib/usage.js?copy=${++copy}`)).accounts;
const weekly = (list) => Object.fromEntries(list.map((a) => [a.id, a.weeklyUsedPct]));

test('an account whose usage may not be read is never looked up', async (t) => {
  const read = t.mock.method(fs, 'readFile');
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  signIn('one', 'acct-1');
  used = { 'acct-1': 91 };
  configure([{ id: 'one', usageAccess: 'denied', usageLimits: { checkedAt: new Date().toISOString(), windows: [{ id: 'w', kind: 'weekly', usedPercent: 12 }] } }]);
  const [account] = await (await load())();
  assert.ok(!read.mock.calls.some((call) => call.arguments[0].endsWith('auth.json')));
  assert.deepEqual(asked, []);
  assert.equal(account.weeklyUsedPct, undefined);
});

test('each Codex home keeps its own limits, whichever is read first', async () => {
  signIn('one', 'acct-1'); signIn('two', 'acct-2');
  used = { 'acct-1': 91, 'acct-2': 3 };
  for (const order of [['one', 'two'], ['two', 'one']]) {
    const accounts = await load();
    asked = [];
    configure(order.map((id) => ({ id })));
    assert.deepEqual(weekly(await accounts()), { one: 91, two: 3 });
    assert.deepEqual(weekly(await accounts()), { one: 91, two: 3 });
    assert.equal(asked.length, 2, 'the second read of each comes from the cache');
  }
});

test('a failed lookup leaves only its own account unknown', async () => {
  signIn('one', 'acct-broken'); signIn('two', 'acct-2');
  used = { 'acct-2': 3 };
  configure([{ id: 'one' }, { id: 'two' }]);
  assert.deepEqual(weekly(await (await load())()), { one: undefined, two: 3 });
});

test('signing in to another account in the same home drops the limits of the last one', async () => {
  const accounts = await load();
  used = { 'acct-1': 91, 'acct-2': 3 };
  configure([{ id: 'one' }]);
  signIn('one', 'acct-1');
  assert.deepEqual(weekly(await accounts()), { one: 91 });
  signIn('one', 'acct-2');
  assert.deepEqual(weekly(await accounts()), { one: 3 });
});
