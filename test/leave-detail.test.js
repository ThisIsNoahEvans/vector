import test from 'node:test';
import assert from 'node:assert/strict';
import { issue, openPage, sorted, work } from './page.js';

const DETAIL = { state: 'OPEN', bodyHTML: 'The original text', commentCount: 0, comments: [] };

/** Open an issue whose text has not arrived yet. finish() makes it arrive, or fail if given an error. */
async function waiting() {
  let settle;
  const page = await openPage({ issues: [issue(1, { ai: sorted() })], jobs: [work(2)], api: {
    '/api/issue': () => new Promise((ok, no) => { settle = (e) => (e ? no(e) : ok(DETAIL)); }),
  } });
  await page.open(1);
  return { page, finish: async (e) => { settle(e); await page.settle(); } };
}

test('issue text that arrives, or fails, after switching to Agents is dropped', async () => {
  for (const error of [undefined, new Error('GitHub is down')]) {
    const { page, finish } = await waiting();
    await page.go('jobs');
    const before = page.$('#main').textContent;
    assert.match(before, /Queued \(1\)/);
    await finish(error); // an uncaught error here fails the test
    assert.equal(page.$('#main').textContent, before);
  }
});

test('an issue left while loading opens as usual later', async () => {
  const { page, finish } = await waiting();
  await page.go('jobs');
  await page.go('decide');
  await page.open(1);
  await finish();
  assert.match(page.$('#original').textContent, /The original text/);
});
