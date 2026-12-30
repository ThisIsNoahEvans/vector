import test from 'node:test';
import assert from 'node:assert/strict';
import { nextState } from '../lib/jobs.js';
import { readMarker, workerPrompt } from '../lib/prompt.js';
import { allowed, pickable, route, SKILL } from '../lib/routing.js';
import { run } from '../lib/run.js';
import { fromCache, onPaceToRunOut } from '../lib/usage.js';
import { openDb, setSettings, getSettings } from '../lib/db.js';

const now = 1_000_000_000;
const at = (over) => nextState({ job: { nudges: 0, idle_since: null }, thread: { status: 'completed', pullRequests: [] }, closed: false, marker: null, now, ...over });

test('a closed issue finishes only once the thread has stopped', () => {
  assert.equal(at({ closed: true }).state, 'done');
  assert.equal(at({ closed: true, thread: { status: 'running' } }).state, 'running');
});
test('blocked, asking, failed and falsely done threads come back to the owner', () => {
  assert.deepEqual(at({ marker: { state: 'BLOCKED', detail: 'Plug it in' } }), { state: 'needs_you', detail: 'Plug it in' });
  for (const status of ['waiting', 'failed', 'interrupted']) assert.equal(at({ thread: { status } }).state, 'needs_you');
  assert.equal(at({ marker: { state: 'DONE', detail: '' } }).state, 'needs_you');
});
test('an idle thread is reminded after a pause, then handed over', () => {
  assert.equal(at({}).state, 'waiting');
  const idle_since = now - 6 * 60_000;
  assert.equal(at({ job: { nudges: 0, idle_since } }).nudge, true);
  assert.equal(at({ job: { nudges: 3, idle_since } }).state, 'needs_you');
  assert.equal(at({ job: { nudges: 0, idle_since }, thread: { status: 'completed', pullRequests: [{ watching: true }] } }).state, 'waiting');
});
test('the last marker line wins, with or without formatting', () => {
  assert.deepEqual(readMarker('TRIAGE: WAITING checks\n\n**TRIAGE: BLOCKED needs DNS access**'), { state: 'BLOCKED', detail: 'needs DNS access' });
  assert.equal(readMarker('I will end with TRIAGE: DONE later'), null);
  assert.equal(readMarker(undefined), null);
});
test('the worker prompt carries the note and any open question', () => {
  const p = workerPrompt({ issue: { url: 'u', number: 4 }, repo: 'a/b', base: 'main', note: 'Use blue', answerNeeded: 'Which colour?' });
  assert.match(p, /Use blue/); assert.match(p, /Which colour\?/); assert.match(p, /Closes #4/);
});

const effort = { id: 'effort', values: ['low', 'medium', 'high'] };
const m = (...ids) => ids.map((id) => ({ id, effort }));
const acc = (id, driver, models, over) => ({ id, label: id, driver, models: m(...models), ...over });
test('routing follows the guide: newest only, own provider only, Carbon never', async () => {
  const accs = [acc('c', 'claudeAgent', ['claude-opus-5-5', 'claude-opus-5-6', 'claude-opus-6']), acc('g', 'antigravity', ['claude-opus-5-5', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-5-neon']), acc('o', 'opencode', ['gpt-6-luna']), acc('x', 'codex', ['gpt-6.2-astra', 'gpt-6.3-astra'])];
  const { ranked } = await route(accs, 8);
  assert.deepEqual(ranked.map((r) => r.model).sort(), ['claude-opus-6', 'gemini-5-neon', 'gpt-6.3-astra']);
  assert.equal((await route([acc('g', 'antigravity', ['gemini-4-carbon'])], 6)).ranked.length, 0);
  assert.equal(allowed('antigravity', 'gemini-4-carbon'), false);
  assert.equal(allowed('cursor', 'grok-4.7'), false);
});
test('models the owner has ruled out are never suggested or offered', async () => {
  const gpt = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'];
  const claude = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-opus-5', 'claude-opus-4-8', 'claude-haiku-5-5', 'claude-haiku-6', 'claude-haiku-4-5'];
  const accs = [acc('x', 'codex', gpt), acc('c', 'claudeAgent', claude), acc('k', 'cursor', ['default', 'grok-4.7', 'claude-opus-5-5'])];
  assert.deepEqual(pickable(accs).map((a) => a.models.map((x) => x.id)), [['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'], ['claude-opus-5-6', 'claude-sonnet-5-6'], ['grok-4.7']]);
  for (const c of [1, 4, 6, 9]) for (const r of (await route(accs, c)).ranked) assert.ok(['gpt-6.3-astra', 'gpt-6.2-sol', 'claude-opus-5-6', 'claude-sonnet-5-6'].includes(r.model), r.model);
  // score.py applies the same rules without the app's own filter.
  const raw = JSON.parse(await run('python3', [`${SKILL}/score.py`, '--allow-weaker', '--escalate'], { input: JSON.stringify({ complexity: 1, accounts: accs.slice(0, 2).map((a) => ({ ...a, models: a.models.map((x) => ({ id: x.id, efforts: x.effort.values })) })) }) }));
  assert.deepEqual(raw.ranked.map((r) => r.model).sort(), ['claude-opus-5-6', 'claude-sonnet-5-6', 'gpt-6.2-sol', 'gpt-6.3-astra']);
});
test('quota about to be lost is used first, and a batch is shared out', async () => {
  const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const two = [acc('fresh', 'claudeAgent', ['claude-opus-5-6'], { weeklyUsedPct: 10, weeklyResetsAt: inHours(160) }), acc('ending', 'claudeAgent', ['claude-opus-5-6'], { weeklyUsedPct: 25, weeklyResetsAt: inHours(24) })];
  assert.equal((await route(two, 8)).ranked[0].account, 'ending');
  assert.equal((await route(two, 8, 0, { ending: 9 })).ranked[0].account, 'fresh');
});
test('the account order comes first, but only among what the guide allows', async () => {
  const first = (driver, label) => ({ driver, label, until: null });
  const accs = [acc('a', 'claudeAgent', ['claude-opus-5-6'], { weeklyUsedPct: 5 }), acc('b', 'claudeAgent', ['claude-opus-5-6', 'claude-haiku-5-5'], { weeklyUsedPct: 90 }), acc('g', 'antigravity', ['gemini-4-helium']), acc('x', 'codex', ['gpt-6.3-astra'], { limitReached: true })];
  const top = async (...priority) => (await route(accs, 8, 0, {}, priority)).ranked.map((r) => r.account);
  assert.deepEqual(await top(), ['a', 'b']);
  assert.deepEqual(await top(first('claudeAgent', 'b')), ['b', 'a']);
  assert.deepEqual(await top(first('codex', 'x'), first('antigravity', 'g'), first('claudeAgent', 'b')), ['b', 'a']); // spent, and too weak
  assert.deepEqual(await top(first('codex', 'b')), ['a', 'b']); // the same name with another provider
});
test('the account order is validated and ends when it says', () => {
  const db = openDb(':memory:');
  const p = (label, until = null) => ({ driver: 'claudeAgent', label, until });
  const set = (accountPriority) => { setSettings(db, { accountPriority }); return getSettings(db).accountPriority.map((x) => x.label); };
  assert.deepEqual(set([p('kept'), p('over', new Date(Date.now() - 1000).toISOString()), p('soon', new Date(Date.now() + 60_000).toISOString())]), ['kept', 'soon']);
  for (const bad of ['x', [null], [p('')], [p('a', 'whenever')], [p('a'), p('a')]]) assert.throws(() => set(bad), /order/);
  assert.deepEqual(set([]), []);
});

test('limits older than fifteen minutes, or of unknown age, count as unknown', () => {
  const t = Date.parse('2026-12-23T12:00:00Z');
  const usage = (checkedAt) => ({ checkedAt, windows: [{ id: '3p-weekly', kind: 'weekly', usedPercent: 0 }, { id: 'w', kind: 'weekly', usedPercent: 60, resetsAt: '2026-12-27T12:00:00Z', windowDurationMins: 10080 }] });
  assert.deepEqual(fromCache(usage('2026-12-23T11:30:00Z'), t), {});
  for (const unknown of [undefined, null, '', 'yesterday']) assert.deepEqual(fromCache(usage(unknown), t), {}, String(unknown));
  const fresh = fromCache(usage('2026-12-23T11:55:00Z'), t);
  assert.equal(fresh.weeklyUsedPct, 60);
  assert.equal(fresh.forecastHit, true); // 60% gone with 3 of 7 days elapsed
  assert.equal(onPaceToRunOut({ usedPercent: 30, resetsAt: '2026-12-27T12:00:00Z', windowDurationMins: 10080 }, t), false);
});

test('one live job per issue, and settings are validated', () => {
  const db = openDb(':memory:');
  const add = (state) => db.prepare('INSERT INTO jobs (issue_id, state, auto, created_at) VALUES (?, ?, 1, 0)').run('a/b#1', state);
  add('cancelled'); add('queued');
  assert.throws(() => add('queued'), /UNIQUE/);
  assert.throws(() => setSettings(db, { maxRunning: 0 }));
  assert.throws(() => setSettings(db, { maxRunning: 51 }));
  assert.throws(() => setSettings(db, { machineLimits: { pc: 0 } }));
  setSettings(db, { maxRunning: 2, machineLimits: { pc: 3, mac: null } });
  assert.deepEqual(getSettings(db).machineLimits, { pc: 3 });
  assert.equal(getSettings(db).maxRunning, 2);
});

test('worker discovery keeps confirmed defects outside the proposal limit and requires approval', () => {
  const prompt = workerPrompt({ issue: { url: 'u', number: 4 }, repo: 'a/b', base: 'main' });
  for (const phrase of ['each confirmed', 'zero to two', 'Improvement:', 'Idea:', 'whole new modules',
    'open and closed', 'separate owner approval']) assert.ok(prompt.includes(phrase), phrase);
});

test('workers distinguish a confirmed PR watch from permission to merge', () => {
  for (const supervisor of [null, { job: 2, run: 1 }]) {
    const prompt = workerPrompt({ issue: { url: 'u', number: 4 }, repo: 'a/b', base: 'main', supervisor });
    assert.match(prompt, /watch_pull_request.*Confirm the watch is active/);
    assert.match(prompt, /If unavailable or unsuccessful.*recheck the current head, base, checks and reviews/);
    const marker = prompt.match(/TRIAGE: \w+ CHECKS/)[0];
    assert.equal(readMarker(marker).detail, 'CHECKS');
    assert.equal(prompt.includes('automatic deployment queue'), Boolean(supervisor));
  }
});

test('the worker prompt asks agents to share the machine, without skipping the checks', () => {
  const prompt = workerPrompt({ issue: { url: 'u', number: 4 }, repo: 'a/b', base: 'trunk' });
  for (const phrase of ['Run the full checks once before you push', 'latest trunk before opening', 'check again before merging', 'Never stop ones you did not start', 'sleep or polling loops']) assert.ok(prompt.includes(phrase), phrase);
});
