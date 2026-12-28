import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { issue, openPage } from './page.js';

const OPEN = 'Approve, put off or close';
const phone = () => openPage({ width: 390, issues: [issue(1), issue(2), issue(3)] });
/** On a narrow screen the list and the panel take turns, by this class. */
const reading = (page) => page.$('.decide').classList.contains('reading');

test('on a phone, ticked issues can be decided together and stay ticked on the way back', async () => {
  const page = await phone();
  assert.ok(!page.button(OPEN));
  page.tick(1); page.tick(3);
  assert.match(page.$('.picked-bar').textContent, /^2 selected/);
  assert.equal(reading(page), false);

  page.button(OPEN).click();
  assert.equal(reading(page), true);
  assert.equal(page.$('.detail h2').textContent, '2 selected');
  page.button('Back to list', page.$('.detail')).click();
  assert.equal(reading(page), false);
  assert.deepEqual(page.ticked(), [1, 3]);

  page.button(OPEN).click();
  page.button('Later', page.$('.detail')).click();
  await page.settle();
  assert.deepEqual(page.sent, [['/api/later', { ids: [issue(1).id, issue(3).id], later: true }]]);
  assert.equal(reading(page), false);
  assert.ok(!page.button(OPEN));
});

test('clearing the selection returns to the list instead of an empty panel', async () => {
  const page = await phone();
  page.tick(1);
  page.button(OPEN).click();
  page.button('Clear selection').click();
  assert.equal(reading(page), false);
  assert.deepEqual(page.ticked(), []);
  assert.ok(!page.button(OPEN));
});

test('the bar is for narrow screens, which hide the panel until it is opened', () => {
  const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const [wide, narrow] = css.split('@media (max-width: 760px) {');
  assert.match(wide, /\.picked-bar \{ display: none; \}/);
  assert.match(narrow, /\n {2}\.picked-bar \{ display: flex;/);
  assert.match(narrow, /\.decide\.reading \.picked-bar[^{]*\{ display: none; \}/);
});
