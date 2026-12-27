import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../lib/db.js';
import { issueHash } from '../lib/github.js';
import { createSync } from '../lib/sync.js';

const make = (db, extra = {}) => createSync({ db, machines: {}, onChange() {}, ...extra });
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, body: 'text', labels: [], commentCount: 0, comments: [], prs: [], ...extra });

/** How issues were stored before unchanged ones were skipped: close the whole repo, then write every row. */
function storeAll(db, repo, issues) {
  const put = db.prepare(`INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET open = 1, data = excluded.data,
      ai_tries = CASE WHEN hash = excluded.hash THEN ai_tries ELSE 0 END, hash = excluded.hash`);
  db.exec('BEGIN');
  db.prepare('UPDATE issues SET open = 0 WHERE repo = ?').run(repo);
  for (const i of issues) put.run(`${repo}#${i.number}`, repo, i.number, JSON.stringify(i), issueHash(i));
  db.exec('COMMIT');
}

function random(seed) {
  let s = seed;
  const next = () => { s = (s * 48271) % 2147483647; return s / 2147483647; };
  return { chance: (p) => next() < p, below: (n) => Math.floor(next() * n) };
}

test('storing only what differs leaves the same rows, in the same order, as writing them all', () => {
  const TEXT = ['', 'plain', 'é 🎉 \u2028', 'half \ud83c', 'nul \u0000 "quoted" \\', "it's 100%"];
  const REPOS = ['a/b', 'A/b', 'a/b2', 'a/b-c', 'a/b.c']; // names that sort next to each other
  for (let seed = 1; seed <= 60; seed++) {
    const { chance, below } = random(seed * 7919);
    const before = openDb(':memory:');
    const after = openDb(':memory:');
    const both = (sql, ...args) => { for (const db of [before, after]) db.prepare(sql).run(...args); };
    const { store } = make(after);
    const github = new Map(REPOS.map((r) => [r, new Map()]));
    for (let step = 0; step < 40; step++) {
      const repo = REPOS[below(REPOS.length)];
      const live = github.get(repo);
      const edits = chance(0.3) ? 0 : below(6);
      for (let e = 0; e < edits; e++) {
        const n = 1 + below(12);
        const old = live.get(n);
        if (!old || chance(0.2)) { live.set(n, issue(n, { body: TEXT[below(TEXT.length)] })); continue; }
        if (chance(0.25)) { live.delete(n); continue; }
        // Some of these change the hash and some only the stored copy.
        live.set(n, { ...old, ...[{ title: TEXT[below(TEXT.length)] }, { body: TEXT[below(TEXT.length)] }, { labels: chance(0.5) ? ['bug'] : [] },
          { updatedAt: String(below(3)) }, { commentCount: below(3) }, { prs: [{ url: 'u', state: chance(0.5) ? 'OPEN' : 'MERGED' }] }][below(6)] });
      }
      let list = [...live.values()];
      if (chance(0.2)) list.reverse();
      if (chance(0.05)) list = [];
      // An issue opened while the pages are being read pushes another onto two of them, perhaps edited in between.
      if (list.length && chance(0.1)) list.push({ ...list[0], title: chance(0.5) ? list[0].title : 'Edited between pages' });
      storeAll(before, repo, list);
      store(repo, list);
      // What the owner, the jobs and the sorter do between syncs.
      const id = `${repo}#${1 + below(12)}`;
      if (chance(0.3)) both('UPDATE issues SET open = ? WHERE id = ?', below(2), id);
      if (chance(0.3)) both('UPDATE issues SET later = ? WHERE id = ?', below(2), id);
      if (chance(0.4)) both("UPDATE issues SET ai_error = 'failed', ai_tries = ai_tries + 1 WHERE id = ?", id);
      if (chance(0.3)) both("UPDATE issues SET ai = '{}', ai_hash = hash, ai_error = NULL, ai_tries = 0 WHERE id = ?", id);
      const rows = (db) => db.prepare('SELECT rowid, * FROM issues').all();
      assert.deepEqual(rows(after), rows(before), `seed ${seed}, step ${step}`);
    }
    before.close(); after.close();
  }
});

test('nothing is written when nothing changed, and only the changed rows otherwise', () => {
  const db = openDb(':memory:');
  const { store } = make(db);
  const list = Array.from({ length: 20 }, (_, i) => issue(i + 1));
  const writes = (issues) => {
    const total = () => db.prepare('SELECT total_changes() AS n').get().n;
    const from = total(); store('a/b', issues); return total() - from;
  };
  assert.equal(writes(list), 20);
  assert.equal(writes(list), 0);
  assert.equal(writes(list.map((i) => (i.number === 3 ? { ...i, labels: ['bug'] } : i))), 1);
  assert.equal(writes(list.slice(1)), 2); // one closed, and the label gone again
  db.close();
});

test("one repo's issues are found by the primary key, not by reading the whole table", async () => {
  const db = openDb(':memory:');
  const used = [];
  const { store, sort } = make({ exec: (sql) => db.exec(sql), prepare: (sql) => { if (sql.includes("'$'")) used.push(sql); return db.prepare(sql); } }, { classify: async () => new Map() });
  store('a/b', [issue(1)]);
  await sort();
  assert.equal(new Set(used).size, 3);
  for (const sql of used) assert.match(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()[0].detail, /^SEARCH issues USING .*INDEX sqlite_autoindex_issues_1 \(id>\? AND id<\?\)/);
  db.close();
});

test('a failure while storing leaves everything as it was', () => {
  const db = openDb(':memory:');
  const { store } = make(db);
  store('a/b', [issue(1), issue(2)]);
  const rows = () => db.prepare('SELECT * FROM issues').all();
  const was = rows();
  assert.throws(() => store('a/b', [issue(1, { title: 'New' }), { number: 3 }]));
  assert.deepEqual(rows(), was);
  db.close();
});

test('each batch sees the titles as they are when it starts, without reading every issue again', async () => {
  const db = openDb(':memory:');
  const reads = [];
  const watched = { exec: (sql) => db.exec(sql), prepare: (sql) => { if (/SELECT number, data/.test(sql)) reads.push(sql); return db.prepare(sql); } };
  const list = Array.from({ length: 120 }, (_, i) => issue(i + 1));
  const now = () => db.prepare("SELECT data, number FROM issues WHERE repo = 'a/b' AND open = 1").all().map((r) => `#${r.number} ${JSON.parse(r.data).title}`);
  const steps = [
    () => {},
    () => db.exec("UPDATE issues SET open = 0 WHERE id = 'a/b#100'"), // closed by the owner
    () => sync.store('a/b', list.map((i) => (i.number === 5 ? { ...i, title: 'Renamed' } : i)).slice(1)),
    () => db.exec("UPDATE issues SET open = 0 WHERE id = 'a/b#101'"),
    () => db.exec("UPDATE issues SET open = 1 WHERE id = 'a/b#1'"), // reopened after the titles were read
    () => sync.store('a/b', [...list, issue(121)]),
  ];
  let batches = 0;
  const wrong = [];
  const sync = make(watched, { classify: async (repo, issues, titles) => {
    const want = repo === 'a/b' ? now() : ['#1 Issue 1'];
    if (JSON.stringify(titles) !== JSON.stringify(want)) wrong.push(batches);
    steps[batches++]?.();
    return new Map(issues.map((i) => [i.number, { summary: 'x' }]));
  } });
  sync.store('a/b', list); sync.store('c/d', [issue(1)]);
  await sync.sort();
  assert.deepEqual(wrong, [], 'batches given titles that were out of date');
  assert.ok(batches >= 15);
  assert.ok(reads.length <= 6, `${reads.length} full reads for ${batches} batches`);
  assert.equal(db.prepare('SELECT count(*) AS n FROM issues WHERE open = 1 AND (ai IS NULL OR ai_error IS NOT NULL)').get().n, 0);
  db.close();
});
