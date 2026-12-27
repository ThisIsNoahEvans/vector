import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, listWork } from '../lib/db.js';
import { createJobs } from '../lib/jobs.js';

const machines = { get: () => undefined, all: () => [], localId: 'local' };
const jobsOf = (db) => createJobs({ db, machines, onChange() {} }).all();

/** How the list was built before the issue_list index: every issue read and parsed whole. */
function before(db, jobs) {
  const issues = db.prepare('SELECT * FROM issues WHERE open = 1').all().map((r) => {
    const { body, comments, ...d } = JSON.parse(r.data);
    return { id: r.id, repo: r.repo, later: Boolean(r.later), ...d, ai: r.ai && JSON.parse(r.ai), aiError: r.ai_error };
  });
  return { issues, jobs: jobs.map((j) => {
    const { title, url } = JSON.parse(db.prepare('SELECT data FROM issues WHERE id = ?').get(j.issue_id).data);
    return { ...j, title, url };
  }) };
}
const same = (db) => {
  const jobs = jobsOf(db);
  const now = listWork(db, jobs);
  assert.equal(JSON.stringify(now), JSON.stringify(before(db, jobs)));
  return now;
};

const TITLES = ['Plain', 'Quotes " and \\ slashes /', 'Accents é, emoji 🎉, \u2028 and \u0000', 'Half an emoji \ud83c', '', '<b>&amp;</b>', '{"body":"not the body"}'];
const issue = (n, extra = {}) => JSON.stringify({ number: n, title: TITLES[n % TITLES.length], body: 'text '.repeat(1500), url: `https://example.invalid/${n}`, labels: n % 2 ? ['bug', 'a "b"'] : [], commentCount: 2,
  comments: [{ author: 'bot', body: 'text '.repeat(200) }], prs: [{ number: 1, body: 'kept', comments: 3 }], score: 1.50, big: 1e21, base: null, ...extra });
const PUT = 'INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET open = 1, data = excluded.data, hash = excluded.hash';

function fill(db) {
  // Ids are not in the order they were added, which is the order they are listed in.
  for (let n = 40; n > 0; n--) db.prepare(PUT).run(`a/b#${n}`, 'a/b', n, issue(n), 'h');
  db.prepare(PUT).run('a/b#99', 'a/b', 99, '{"title":"No text or address"}', 'h');
  for (const n of [1, 2, 2, 3, 30, 99]) db.prepare("INSERT INTO jobs (issue_id, state, pick, auto, created_at) VALUES (?, 'done', '{\"env\":\"local\"}', 1, 0)").run(`a/b#${n}`);
}

test('the listed issues and jobs are the same as when every issue was read whole, after every kind of write', () => {
  const db = openDb(':memory:');
  assert.deepEqual(same(db), { issues: [], jobs: [] });
  fill(db);
  const all = same(db);
  assert.equal(all.issues.length, 41);
  assert.ok(all.issues.every((i) => !('body' in i) && !('comments' in i)));

  db.prepare('UPDATE issues SET open = 0 WHERE id IN (?, ?)').run('a/b#2', 'a/b#5');
  const closed = same(db);
  assert.equal(closed.issues.length, 39);
  assert.deepEqual(closed.jobs.filter((j) => j.issue_id === 'a/b#2').map((j) => [j.title, j.url]), Array(2).fill([TITLES[2], 'https://example.invalid/2']));

  db.prepare('UPDATE issues SET ai = ?, ai_error = NULL WHERE id = ?').run('{"summary":"é \\" 🎉"}', 'a/b#7');
  db.prepare('UPDATE issues SET ai_error = ?, later = 1 WHERE id = ?').run('failed', 'a/b#8');
  same(db);
  db.prepare(PUT).run('a/b#2', 'a/b', 2, issue(2, { title: 'Renamed and reopened' }), 'h2');
  assert.equal(same(db).jobs.find((j) => j.issue_id === 'a/b#2').title, 'Renamed and reopened');
  db.exec("BEGIN; UPDATE issues SET open = 0, data = '{}'; ROLLBACK");
  assert.equal(same(db).issues.length, 40);
});

test('a database from before the index upgrades in place, and still works after going back to the old code and forward again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-state-'));
  try {
    const file = join(dir, 't.sqlite');
    let db = openDb(file);
    db.exec('DROP INDEX issue_list');
    fill(db);
    db.close();
    db = openDb(file);
    assert.equal(same(db).issues.length, 41);
    // The old code neither knows about the index nor drops it.
    db.prepare(PUT).run('a/b#3', 'a/b', 3, issue(3, { title: 'Written by the old code' }), 'h3');
    db.close();
    db = openDb(file);
    assert.equal(same(db).jobs.find((j) => j.issue_id === 'a/b#3').title, 'Written by the old code');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    db.close();
  } finally { rmSync(dir, { recursive: true }); }
});

test('listing is answered from the index, without reading the issues table', () => {
  const db = openDb(':memory:');
  fill(db);
  const queries = [];
  listWork({ prepare: (sql) => { queries.push(sql); return db.prepare(sql); } }, jobsOf(db));
  assert.equal(queries.length, 1);
  for (const sql of queries) {
    assert.match(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join('\n'), /issues USING COVERING INDEX issue_list/);
    // The plan is called covering even when an expression is still worked out from the table, so check that nothing is.
    assert.ok(!db.prepare(`EXPLAIN ${sql}`).all().some((o) => o.opcode === 'Function'), 'the fields come from the index');
  }
  // Other queries for open issues must keep reading the table, in the order issues were added.
  for (const sql of ['SELECT * FROM issues WHERE open = 1', "SELECT number, data FROM issues WHERE repo = 'a/b' AND open = 1"]) {
    assert.deepEqual(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail), ['SCAN issues']);
  }
});
