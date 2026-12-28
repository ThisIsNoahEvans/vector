import test from 'node:test';
import assert from 'node:assert/strict';
import { issue, openPage } from './page.js';

/** Close every listed issue together, then press Undo. Returns the page and the ids in each reopening request. */
async function closeAndUndo(count, reopen) {
  const batches = [];
  const page = await openPage({ issues: Array.from({ length: count }, (_, i) => issue(i + 1)), api: {
    '/api/reopen': ({ ids }) => { batches.push(ids); return reopen(ids, batches.length); },
  } });
  page.$('.group input').click();
  page.button(`Close ${count} issues`).click();
  await page.settle();
  assert.match(page.toast(), new RegExp(`^${count} issues closed`));
  page.button('Undo').click();
  await page.settle();
  return { page, batches };
}

test('undoing 201 closures reopens them in batches the server accepts', async () => {
  const { page, batches } = await closeAndUndo(201, () => ({ ok: true, failed: [] }));
  assert.deepEqual(batches.map((ids) => ids.length), [200, 1]);
  assert.equal(new Set(batches.flat()).size, 201);
  assert.equal(page.toast(), 'Reopened');
});

test('an issue that could not be reopened is named, and the rest are not called a success', async () => {
  const { page } = await closeAndUndo(3, (ids) => ({ ok: false, failed: [{ id: ids[1], error: 'Not Found' }] }));
  assert.equal(page.toast(), `2 reopened. 1 failed: ${page.sent[1][1].ids[1]}: Not Found`);
  assert.ok(page.$('#toast').classList.contains('is-error'));
});

test('a batch that never got through is counted, and the next one is still sent', async () => {
  const { page, batches } = await closeAndUndo(201, (ids, n) => { if (n === 1) throw new Error('Connection lost'); return { ok: true, failed: [] }; });
  assert.equal(batches.length, 2);
  assert.equal(page.toast(), `1 reopened. 200 failed: ${batches[0][0]}: Connection lost`);
});
