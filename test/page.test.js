import test from 'node:test';
import assert from 'node:assert/strict';
import { issue, openPage, sorted } from './page.js';

test('the page lists issues, opens one and approves it with the model shown', async () => {
  const page = await openPage({ issues: [issue(1, { ai: sorted() }), issue(2)] });
  assert.equal(page.$$('.item').length, 2);
  await page.open(1);
  assert.equal(page.$('.detail h2').textContent, 'Issue 1');
  assert.equal(page.$('#model').value, 'a|m1');
  page.$('#note').type('Use blue');
  page.$('#do-approve').click();
  await page.settle();
  assert.deepEqual(page.sent, [['/api/approve', { ids: ['example/app#1'], pick: null, note: 'Use blue' }]]);
  assert.match(page.toast(), /^Issue approved/);
});
