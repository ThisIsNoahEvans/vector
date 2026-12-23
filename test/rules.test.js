import test from 'node:test';
import assert from 'node:assert/strict';
import { nextState } from '../lib/jobs.js';
import { readMarker, workerPrompt } from '../lib/prompt.js';
import { parseTiers, candidates, allowed, effortFor } from '../lib/routing.js';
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

const guide = `| **1–2** | **Tier 4 — Light** | \`1.0x\` | \`gpt-6-luna\`, newest \`claude-haiku-*\` |
| **3–5** | **Tier 3 — Focused** | \`2.5x\` | \`gemini-4-hydrogen\` |
| **6–7** | **Tier 2 — Strong** | \`5.0x\` | newest \`claude-sonnet-*\` |
| **8–10** | **Tier 1 — Deep** | \`10.0x\` | newest \`claude-opus-*\` |`;
const effort = { id: 'effort', values: ['low', 'medium', 'high'] };
test('candidates follow the guide: newest only, each family through its own provider', () => {
  const m = (...ids) => ids.map((id) => ({ id, effort }));
  const got = candidates([
    { id: 'c', driver: 'claudeAgent', models: m('claude-opus-5-5', 'claude-opus-5-6', 'claude-haiku-5-5') },
    { id: 'g', driver: 'antigravity', models: m('claude-opus-5-5', 'gemini-4-hydrogen') },
    { id: 'o', driver: 'opencode', models: m('gpt-6-luna') },
  ], parseTiers(guide), 'high').map((x) => `${x.account}/${x.model}/${x.tier}`).sort();
  assert.deepEqual(got, ['c/claude-haiku-5-5/4', 'c/claude-opus-5-6/1', 'g/gemini-4-hydrogen/3']);
  assert.equal(allowed('cursor', 'grok-4.7'), false);
  assert.throws(() => parseTiers('no table'));
});
test('high stakes raise effort', () => { assert.equal(effortFor(4), 'medium'); assert.equal(effortFor(4, 2), 'high'); });

test('limits older than fifteen minutes count as unknown', () => {
  const t = Date.parse('2026-12-23T12:00:00Z');
  const usage = (checkedAt) => ({ checkedAt, windows: [{ id: '3p-weekly', kind: 'weekly', usedPercent: 0 }, { id: 'w', kind: 'weekly', usedPercent: 60, resetsAt: '2026-12-27T12:00:00Z', windowDurationMins: 10080 }] });
  assert.deepEqual(fromCache(usage('2026-12-23T11:30:00Z'), t), {});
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
  setSettings(db, { maxRunning: 2 });
  assert.equal(getSettings(db).maxRunning, 2);
});
