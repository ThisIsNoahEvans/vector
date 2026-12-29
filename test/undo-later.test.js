import test from 'node:test';
import assert from 'node:assert/strict';
import { issue, openPage } from './page.js';

for (const [count, on, sizes] of [[201, true, [200, 1]], [400, false, [200, 200]]]) {
  test(`undo splits a Later decision on ${count} issues into accepted batches`, async () => {
    const page = await openPage({ issues: Array.from({ length: count }, (_, i) => issue(i + 1, { later: !on })) });
    if (!on) page.$$('#tabs button')[1].click();
    page.$('.group input').click();
    page.button(on ? 'Later' : 'Back to Decide', page.$('.detail')).click();
    await page.settle();
    page.button('Undo').click();
    await page.settle();

    const [first, second, ...undo] = page.sent.map(([path, body]) => {
      assert.equal(path, '/api/later');
      return body;
    });
    assert.deepEqual(undo.map(({ ids }) => ids.length), sizes);
    assert.ok(undo.every(({ later }) => later === !on));
    assert.deepEqual(undo.flatMap(({ ids }) => ids), [...first.ids, ...second.ids]);
  });
}

test('undo skips failed forward IDs and reports undo failures across batches', async () => {
  const issues = Array.from({ length: 202 }, (_, i) => issue(i + 1));
  const page = await openPage({ issues, api: {
    '/api/later': ({ ids, later }) => {
      if (later && ids.includes(issues[0].id)) return { failed: [{ id: issues[0].id, error: 'Unavailable' }] };
      if (!later && ids.length === 200) throw new Error('Connection lost');
      return { failed: [] };
    },
  } });
  page.$('.group input').click();
  page.button('Later', page.$('.detail')).click();
  await page.settle();
  assert.match(page.toast(), /201 put off\. 1 failed: Unavailable/);
  page.button('Undo').click();
  await page.settle();

  const undo = page.sent.filter(([, body]) => !body.later).map(([, body]) => body.ids);
  assert.deepEqual(undo.map((ids) => ids.length), [200, 1]);
  assert.deepEqual(new Set(undo.flat()), new Set(issues.slice(1).map(({ id }) => id)));
  assert.equal(page.toast(), `1 restored. 200 failed: ${undo[0][0]}: Connection lost`);
  assert.ok(page.$('#toast').classList.contains('is-error'));
});
