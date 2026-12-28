import test from 'node:test';
import assert from 'node:assert/strict';
import { issue, openPage, sorted } from './page.js';

async function unsorted() {
  const page = await openPage({ issues: [issue(1)] });
  await page.open(1);
  page.server.issues[0].ai = sorted({ duplicate_of: 9 });
  return page;
}

test('sorting shows the summary without replacing a comment or manual model choice', async () => {
  const page = await unsorted();
  page.$('#model').choose('a|m2');
  const comment = page.$('#comment');
  comment.type('Still writing');
  await page.poll();
  assert.equal(page.$('.lede').textContent, 'A summary');
  assert.ok(page.active === comment && comment.isConnected);
  assert.equal(page.$('#comment').value, 'Still writing');
  assert.equal(page.$('#model').value, 'a|m2');
  page.$('#do-close').click();
  assert.equal(page.$('#close input:checked').value, 'duplicate');
});

test('sorting preserves a chosen close reason, explanation and approval note even after hiding the form', async () => {
  for (const hide of [false, true]) {
    const page = await unsorted();
    page.$('#do-close').click();
    page.$('#close input[value=completed]').click();
    page.$('#close textarea').type('Fixed earlier');
    if (hide) page.$('#do-close').click();
    if (hide) page.$('#note').type('Remember this');
    await page.poll();
    assert.equal(page.$('.lede').textContent, 'A summary');
    assert.equal(page.$('#close').hidden, hide);
    assert.equal(page.$('#close input:checked').value, 'completed');
    assert.equal(page.$('#close textarea').value, 'Fixed earlier');
    if (hide) assert.equal(page.$('#note').value, 'Remember this');
  }
});
