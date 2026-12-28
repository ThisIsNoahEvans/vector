import test from 'node:test';
import assert from 'node:assert/strict';
import { issue, openPage } from './page.js';

const three = () => [issue(1, { title: 'Alpha' }), issue(2, { title: 'Beta' }), issue(3, { title: 'Beta too' })];
const ids = (...numbers) => numbers.map((n) => issue(n).id);
const heading = (page) => page.$('.detail h2')?.textContent;
const search = (page, text) => page.$('#q').type(text);
async function ticked(options) {
  const page = await openPage({ issues: three(), ...options });
  for (const n of [1, 2, 3]) page.tick(n);
  assert.equal(heading(page), '3 selected');
  return page;
}

test('approve, later and close act only on ticked issues that the filters still show', async () => {
  for (const [label, path] of [['Approve 2, build and deploy', '/api/approve'], ['Later', '/api/later'], ['Close 2 issues', '/api/close']]) {
    const page = await ticked();
    search(page, 'beta');
    assert.equal(heading(page), '2 selected');
    assert.doesNotMatch(page.$('.detail').textContent, /Alpha/);
    page.button(label, page.$('.detail')).click();
    await page.settle();
    assert.deepEqual(page.sent.map(([to, body]) => [to, body.ids]), [[path, ids(2, 3)]]);
  }
});

test('filtering out every ticked issue takes the bulk actions away', async () => {
  const page = await ticked();
  const old = ['Approve 3, build and deploy', 'Later', 'Close 3 issues'].map((label) => page.button(label, page.$('.detail')));
  search(page, 'nothing matches this');
  assert.match(page.$('.detail').textContent, /^Choose an issue/);
  for (const button of old) button.click(); // even one pressed in the same moment
  await page.settle();
  assert.deepEqual(page.sent, []);
});

test('an issue that goes away in a refresh leaves the panel, which keeps what was typed', async () => {
  const page = await ticked();
  page.$('#close textarea').type('Closing these for now');
  page.$$('#close input').find((el) => el.getAttribute('value') === 'completed').click();
  page.server.issues = three().slice(1);
  await page.poll();
  assert.equal(heading(page), '2 selected');
  page.button('Close 2 issues').click();
  await page.settle();
  assert.deepEqual(page.sent, [['/api/close', { ids: ids(2, 3), reason: 'completed', comment: 'Closing these for now' }]]);
});

test('a refresh during a decision does not offer the same issues again until it is over', async () => {
  let finish;
  const page = await ticked({ api: { '/api/approve': () => new Promise((ok) => { finish = ok; }) } });
  page.button('Approve 3, build and deploy').click();
  await page.settle();
  page.server.issues = three().slice(1);
  await page.poll();
  assert.equal(page.button('Approve 2, build and deploy'), undefined);
  finish({ ok: false, failed: ids(1, 2, 3).map((id) => ({ id, error: 'Refused' })) });
  await page.settle();
  assert.equal(heading(page), '2 selected');
  assert.equal(page.button('Approve 2, build and deploy').disabled, false);
});
