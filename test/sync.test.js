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
