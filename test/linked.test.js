import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedGroups } from '../lib/linked.js';

test('one-way references group transitively, scoped to approved unfinished targets', () => {
  const jobs = ['a/b#1', 'a/b#2', 'a/b#3', 'c/d#3', 'e/f#5', 'a/b#6', 'a/b#7'].map((issue_id, id) => ({ id, issue_id, state: 'queued' }));
  jobs[1].body = 'Alongside #1, #6, #7, #99, C/D#3 and unrelated/repo#3';
  jobs[3].comments = [{ body: 'https://github.com/e/f/issues/5#issuecomment-1' }];
  jobs[5].state = 'cancelled';
  jobs[6].state = 'done';
  assert.deepEqual(linkedGroups(jobs, j => j).map(g => g.map(j => j.id)), [[0,1,3,4],[2],[5],[6]]);
});
