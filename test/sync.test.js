import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../lib/db.js';
import { createSync } from '../lib/sync.js';

test('changed issues are sorted again unless an agent is already on them', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const asked = [];
  const sync = createSync({ db, machines: {}, onChange() {}, classify: async (repo, issues) => {
    asked.push(...issues.map((i) => i.number));
    return new Map(issues.map((i) => [i.number, { summary: 'new' }]));
  } });
  const add = (n, state, ai = '{"summary":"old"}') => {
    db.prepare("INSERT INTO issues (id, repo, number, data, hash, ai, ai_hash) VALUES (?, 'a/b', ?, ?, 'new', ?, ?)")
      .run(`a/b#${n}`, n, JSON.stringify({ number: n, title: 'T' }), ai, ai && 'old');
    if (state) db.prepare('INSERT INTO jobs (issue_id, state, auto, created_at) VALUES (?, ?, 1, 0)').run(`a/b#${n}`, state);
  };
  add(1); add(2, 'queued'); add(3, 'cancelled'); add(4, 'done');
  add(5, 'starting'); add(6, 'running'); add(7, 'waiting'); add(8, 'needs_you');
  add(9, 'running', null); // never sorted, so the page has nothing to show for it
  await sync.sort();
  assert.deepEqual(asked.sort(), [1, 2, 3, 4, 9]);

  db.prepare("UPDATE jobs SET state = 'cancelled' WHERE issue_id = 'a/b#6'").run();
  asked.length = 0;
  await sync.sort();
  assert.deepEqual(asked, [6]); // withdrawn, so the owner is deciding again
});

function pending(db, number, tries = 0, error = null) {
  db.prepare("INSERT INTO issues (id, repo, number, data, hash, ai_error, ai_tries) VALUES (?, 'a/b', ?, ?, 'new', ?, ?)")
    .run(`a/b#${number}`, number, JSON.stringify({ number, title: 'Sample' }), error, tries);
}

test('a quota pause costs no tries and the next pass includes old quota failures', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const warnings = t.mock.method(console, 'warn', () => {});
  const { claudeEnv } = await import('../lib/classify.js');
  const quota = 'No Claude account has quota left';
  pending(db, 1, 3, quota);
  pending(db, 2, 2, 'earlier failure');
  pending(db, 3, 3, 'invalid response');
  for (let n = 4; n < 84; n++) pending(db, n);
  const before = db.prepare('SELECT * FROM issues ORDER BY id').all();
  let ready = false;
  let checks = 0;
  const asked = [];
  const sync = createSync({
    db, machines: {}, onChange() {},
    classifierEnv: async () => {
      ++checks;
      if (!ready) return claudeEnv([]);
      return { marker: true };
    },
    classify: async (repo, issues, titles, env) => {
      assert.equal(env.marker, true);
      asked.push(...issues.map(i => i.number));
      return new Map(issues.map(i => [i.number, { summary: 'ready' }]));
    },
  });
  await sync.sort();
  assert.equal(checks, 1);
  assert.equal(asked.length, 0);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(db.prepare('SELECT * FROM issues ORDER BY id').all(), before);
  assert.equal(sync.status.sorting, 0);
  ready = true;
  await sync.sort();
  assert.equal(new Set(asked).size, 82);
  assert.ok(asked.includes(1));
  assert.ok(!asked.includes(3));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM issues WHERE ai_hash = hash AND ai_tries = 0 AND ai_error IS NULL').get().n, 82);
  assert.equal(db.prepare('SELECT ai_tries FROM issues WHERE number = 3').get().ai_tries, 3);
});

test('real failures stop after three tries even for rows previously stuck on quota', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  t.mock.method(console, 'warn', () => {});
  pending(db, 1, 3, 'No Claude account has quota left');
  pending(db, 2);
  let calls = 0;
  const sync = createSync({ db, machines: {}, onChange() {}, classify: async () => {
    calls++;
    throw new Error('bad classifier response');
  } });
  await sync.sort();
  await sync.sort();
  assert.equal(calls, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM issues WHERE ai_tries = 3 AND ai_error = 'bad classifier response'").get().n, 2);
});

test('a pass that loses quota keeps completed answers and leaves later batches pending', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const warnings = t.mock.method(console, 'warn', () => {});
  const { claudeEnv } = await import('../lib/classify.js');
  for (let n = 1; n <= 70; n++) pending(db, n);
  let checks = 0;
  const sync = createSync({ db, machines: {}, onChange() {},
    classifierEnv: async () => ++checks === 1 ? {} : claudeEnv([]),
    classify: async (repo, issues) => new Map(issues.map(i => [i.number, { summary: 'done' }])),
  });
  await sync.sort();
  const done = db.prepare('SELECT COUNT(*) AS n FROM issues WHERE ai IS NOT NULL').get().n;
  assert.ok(done > 0 && done < 70);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(db.prepare('SELECT SUM(ai_tries) AS n FROM issues').get().n, 0);
});

test('a quota refusal inside the classifier also stops the pass', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const warnings = t.mock.method(console, 'warn', () => {});
  pending(db, 1);
  let calls = 0;
  const sync = createSync({ db, machines: {}, onChange() {}, classify: async () => {
    if (++calls > 1) throw new Error('unexpected retry');
    throw new Error('No Claude account has quota left');
  } });
  await sync.sort();
  assert.equal(calls, 1);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(db.prepare('SELECT ai_tries FROM issues').get().ai_tries, 0);
});
