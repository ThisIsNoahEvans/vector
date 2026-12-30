import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, work } from './page.js';

const jobs = (n, over) => Array.from({ length: n }, (_, i) => work(i + 1, over));
const headings = (page) => page.$$('.jobs h2').map((el) => el.textContent);

test('every unfinished job is counted and can be acted on, however many there are', async () => {
  for (const [state, name, label] of [['queued', 'Queued', 'Withdraw'], ['needs_you', 'Needs you', 'Back to Issues']]) {
    const page = await openPage({ jobs: jobs(51, { state }) });
    await page.go('jobs');
    assert.deepEqual(headings(page), [`${name} (51)`]);
    const rows = page.$$('.job');
    assert.equal(new Set(rows.map((el) => el.querySelector('b').textContent)).size, 51);
    page.button(label, rows[50]).click();
    await page.settle();
    assert.deepEqual(page.sent, [['/api/job', { id: 51, action: 'cancel', message: '' }]]);
  }
});

test('starting jobs are counted with the working ones', async () => {
  const page = await openPage({ jobs: [...jobs(30, { state: 'running' }), ...jobs(60, { state: 'starting' }).slice(30)] });
  await page.go('jobs');
  assert.deepEqual(headings(page), ['Working (60)']);
  assert.equal(page.$$('.job').length, 60);
});

test('finished jobs give their real total and show the latest 50', async () => {
  const page = await openPage({ jobs: Array.from({ length: 51 }, (_, i) => work(i + 1, { state: 'done', ended_at: i + 1 })) });
  await page.go('jobs');
  assert.deepEqual(headings(page), ['Finished (51)']);
  const titles = page.$$('.job').map((el) => el.querySelector('b').textContent);
  assert.deepEqual([titles.length, titles[0], titles[49]], [50, 'Issue 51', 'Issue 2']);
  assert.match(page.$('.jobs').textContent, /Showing the latest 50\./);
});
