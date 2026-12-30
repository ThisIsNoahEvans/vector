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

test('the host summary and section links belong to the selected machine', async () => {
  const laptop = { ...remote, status: 'online', problems: [], cpu: 10, memory: 77, disk: 42,
    threads: [{ id: 't', title: 'Fix a regression', state: 'running' }] };
  const page = await openPage({ hash: '#host/c-2', api: { '/api/overview': () => ({ hosts: [host, laptop] }) } });
  assert.equal(page.$('#main').hidden, true);
  assert.equal(page.$('#host-lead').hidden, false);
  assert.match(page.$('#host-lead').textContent, /Laptop.*Online.*CPU10%.*Memory77%.*Active agents1.*Fix a regression/);
  assert.equal(page.$('[data-page=history]').getAttribute('href'), '#machine/c-2/history');
  assert.equal(page.$('[data-page=storage]').getAttribute('href'), '#storage/c-2');
  assert.equal(page.$('[data-key=inspect-agents]').getAttribute('href'), '#agents/c-2');
});

test('search stays visible and an issue removed remotely cannot still be approved', async () => {
  const page = await openPage({ issues: [issue(1), issue(2)] });
  page.$('#q').type('Issue 1');
  await page.go('hosts');
  await page.go('decide');
  assert.equal(page.$('#q').value, 'Issue 1');
  await page.open(1);
  assert.ok(page.$('#do-approve'));
  page.server.issues.shift();
  await page.poll();
  assert.equal(page.$('#do-approve'), null);
});

test('unsent notes and comments are isolated by issue when checking hosts', async () => {
  const page = await openPage({ issues: [issue(1), issue(2)] });
  await page.open(1);
  page.$('#note').type('Check the logs');
  page.$('#comment').type('Following up');
  page.$('#do-close').click();
  page.$('#close input[value=completed]').click();
  page.$('#close textarea').type('Confirmed');
  await page.go('hosts');
  await page.go('decide');
  await page.open(2);
  assert.equal(page.$('#note').value, '');
  assert.equal(page.$('#comment').value, '');
  await page.open(1);
  assert.equal(page.$('#note').value, 'Check the logs');
  assert.equal(page.$('#comment').value, 'Following up');
  assert.equal(page.$('#close textarea').value, 'Confirmed');
  assert.equal(page.$('#close input:checked').value, 'completed');
  page.button('Post comment').click();
  await page.settle();
  assert.equal(page.$('#comment').value, '');
});

test('new questions appear while typing and drafts only follow the original question', async () => {
  const one = work(1, { state: 'needs_you', thread_id: 'a', detail: 'Which project?' });
  const page = await openPage({ hash: '#waiting', jobs: [one] });
  const answer = page.$('.job form input');
  answer.type('Studio');
  page.server.jobs.push(work(2, { state: 'needs_you', thread_id: 'b', detail: 'Ready?' }));
  await page.poll();
  assert.equal(page.$$('.job').length, 2);
  assert.ok(page.active === answer && answer.isConnected);
  assert.equal(answer.value, 'Studio');
  await page.go('hosts');
  await page.go('waiting');
  assert.equal(page.$('.job form input').value, 'Studio');
  one.detail = 'Which machine?';
  await page.poll();
  assert.equal(page.$('.job form input').value, '');
});

test('new host samples update the chart and meters without disturbing work or keyboard focus', async () => {
  let cpu = 23;
  const api = { '/api/overview': () => ({ hosts: [{ ...host, cpu }], history: [
    { ts: 1000, cpuPct: 20, memPct: 40 }, { ts: 2000, cpuPct: cpu, memPct: 44 },
  ] }) };
  const page = await openPage({ hash: '', issues: [issue(1)], api });
  const first = page.$('.v-row');
  const chart = page.$('.v-plot');
  first.focus();
  cpu = 50;
  await page.poll();
  assert.ok(page.active === first && first.isConnected);
  assert.ok(chart === page.$('.v-plot'));
  assert.match(chart.getAttribute('aria-valuetext'), /CPU 50%.*Memory 44%/);
  assert.match(page.$('.v-host').textContent, /CPU50%/);
  assert.equal(page.$('#net-banner').hidden, true);
});
