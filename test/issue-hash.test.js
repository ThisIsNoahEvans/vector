import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPrompt } from '../lib/classify.js';
import { openDb } from '../lib/db.js';
import { createSync } from '../lib/sync.js';

const comment = (n, body = `Comment ${n}`) => ({ author: 'someone', body, at: `2026-01-0${n}T00:00:00Z` });
const ISSUE = { number: 1, title: 'Title', body: 'Body', url: 'https://git.invalid/a/b/issues/1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z', labels: ['bug', 'ui'], commentCount: 4,
  comments: [1, 2, 3, 4].map((n) => comment(n)), prs: [{ number: 7, title: 'Fix it', state: 'OPEN', url: 'https://git.invalid/a/b/pull/7' }], base: 'main', appOs: 'any' };
const pr = (over) => ({ prs: [{ ...ISSUE.prs[0], ...over }] });
const CHANGES = {
  title: { title: 'Other' }, body: { body: 'Other' }, 'a label added': { labels: ['bug', 'ui', 'later'] }, 'a label removed': { labels: ['bug'] },
  'a recent comment edited': { comments: [comment(1), comment(2), comment(3, 'Edited'), comment(4)] },
  'a comment added': { comments: [comment(2), comment(3), comment(4), comment(5)], commentCount: 5 },
  'a pull request renamed': pr({ title: 'Now shipped' }), 'a pull request merged': pr({ state: 'MERGED' }), 'no pull request': { prs: [] },
};

/** A database, and a sync that records which issues it asks the classifier about. */
function setup(db = openDb(':memory:')) {
  const asked = [];
  const { store, sort } = createSync({ db, machines: {}, onChange() {}, classify: async (repo, issues) => {
    asked.push(...issues.map((i) => i.number));
    return new Map(issues.map((i) => [i.number, { summary: 'x' }]));
  } });
  const sync = async (...issues) => { asked.length = 0; store('a/b', issues); await sort(); return [...asked]; };
  return { db, sync };
}

test('an issue is sorted again when anything the classifier reads about it changes', async () => {
  const prompt = (i) => buildPrompt('a/b', [i], []);
  for (const [name, change] of Object.entries(CHANGES)) {
    const { sync } = setup();
    const next = { ...ISSUE, ...change };
    assert.notEqual(prompt(next), prompt(ISSUE), name);
    assert.deepEqual(await sync(ISSUE), [1]);
    assert.deepEqual(await sync(next), [1], name);
    assert.deepEqual(await sync(next), [], `${name}, then nothing`);
  }
});

test('an issue is not sorted again for anything the classifier does not read', async () => {
  const { sync } = setup();
  await sync(ISSUE);
  for (const same of [{}, { updatedAt: '2026-02-01T00:00:00Z' }, { labels: ['ui', 'bug'] }, { comments: [comment(1, 'Older, edited'), ...ISSUE.comments.slice(1)] }, { base: 'trunk' }]) {
    assert.deepEqual(await sync({ ...ISSUE, ...same }), [], JSON.stringify(same));
  }
});

test('issues sorted by an earlier version are not all sorted again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-hash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 't.sqlite');
  const earlier = (i) => createHash('sha256').update(JSON.stringify([i.title, i.body, i.commentCount, i.prs.map((p) => [p.url, p.state])])).digest('hex');
  const issues = [1, 2, 3].map((number) => ({ ...ISSUE, number }));
  let db = openDb(file);
  for (const i of issues) db.prepare("INSERT INTO issues (id, repo, number, data, hash, ai, ai_hash) VALUES (?, 'a/b', ?, ?, ?, '{}', ?)").run(`a/b#${i.number}`, i.number, JSON.stringify(i), earlier(i), i.number === 3 ? 'changed since' : earlier(i));
  db.close();
  for (const want of [[3], []]) { // and again after another restart
    db = openDb(file);
    assert.deepEqual(await setup(db).sync(...issues), want);
    db.close();
  }
});
