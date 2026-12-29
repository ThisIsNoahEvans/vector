import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, work, issue } from './page.js';

const host = { id: 'local', name: 'Desk', status: 'online', problems: [], threads: [] };
const remote = { id: 'c-2', name: 'Laptop', status: 'offline', problems: ['Offline'], seen: 1 };

test('overview opens first, links to work, separates stale machines and counts each question once', async () => {
  const waiting = [{ threadId: 'a', title: 'Already in jobs' }, { threadId: 'b', title: 'Native request' }];
  const api = { '/api/overview': () => ({ hosts: [host, remote], waiting }) };
  const page = await openPage({ hash: '', issues: [issue(1)], jobs: [work(2, { state: 'needs_you', thread_id: 'a' })], api });
  assert.equal(page.$('#view-name').textContent, 'Overview');
  assert.ok(page.$('#main').textContent.includes('Issue 1'));
  assert.ok(page.$('#main').textContent.includes('Laptop'));
  assert.match(page.$('#shortcuts').textContent, /Waiting agents2Unhealthy hosts1/);
  page.$('[data-page=waiting]').click();
  assert.equal(page.$$('.job').length, 1);
  assert.ok(page.$('#main').textContent.includes('Native request'));
  page.$('[data-page=unhealthy]').click();
  assert.equal(page.$$('.v-host').length, 1);
  assert.match(page.$('.v-host').textContent, /Laptop.*Last known/);
  page.$('[data-page=overview]').click();
  page.$('.v-row').click();
  assert.ok(page.$('.detail').textContent.includes('Issue 1'));
});

test('a failed host refresh leaves issue decisions available', async () => {
  const page = await openPage({ hash: '', issues: [issue(1)], api: { '/api/overview': () => { throw new Error('Unavailable'); } } });
  assert.match(page.$('#main').textContent, /Host data unavailable/);
  page.$('[data-page=decide]').click();
  assert.equal(page.$$('.item').length, 1);
});
