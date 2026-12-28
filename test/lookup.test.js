import test from 'node:test';
import assert from 'node:assert/strict';
import { lookup } from '../lib/lookup.js';

test('ten issue and PR summaries across repositories share a single read', async () => {
  const refs = Array.from({ length: 10 }, (_, i) => `sample/app-${i}#12`);
  let calls = 0;
  const rows = await lookup(refs, async query => {
    calls++;
    assert.match(query, /^query \{/);
    const data = {};
    for (const [i, url] of refs.entries()) {
      assert.ok(query.includes(`r${i}: repository(owner: "sample", name: "app-${i}")`));
      data['r' + i] = { issueOrPullRequest: { url, state: 'OPEN', reviewDecision: null } };
    }
    return { data };
  });
  assert.equal(calls, 1);
  assert.deepEqual(rows.map(row => row.url), refs);
  assert.equal(rows[0].reviewDecision, null);
});

test('invalid input makes no calls and partial responses fail the batch', async () => {
  const ref = 'sample/app#12';
  for (const refs of [[], Array(21).fill(ref), [ref, 'a/b"#1'], ['a/b#0']]) {
    await assert.rejects(lookup(refs, assert.fail), /owner\/repo/);
  }
  await assert.rejects(lookup([ref], async () => ({ errors: [{}] })), /lookup errors/);
  await assert.rejects(lookup([ref], async () => ({ data: { r0: null } })), /No result/);
});
