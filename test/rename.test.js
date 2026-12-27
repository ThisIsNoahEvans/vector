import test from 'node:test';
import assert from 'node:assert/strict';
import { connection, fakeGitHub } from './fake-github.js';
import { openDb } from '../lib/db.js';
import { issueHash } from '../lib/github.js';
import { createJobs } from '../lib/jobs.js';
import { keepLearned } from '../lib/machines.js';
import { createSync } from '../lib/sync.js';

let ids = 0;
let gh;
test.beforeEach(() => { gh = fakeGitHub(); });
test.afterEach(() => gh.restore());

function addRepo(name, count) {
  const list = [];
  const repo = {
    __typename: 'Repository', id: `R${++ids}`, nameWithOwner: name, description: '', primaryLanguage: null, hasIssuesEnabled: true,
    defaultBranchRef: { name: 'main' }, object: { __typename: 'Tree', entries: [{ name: 'src' }] },
    issues: connection(() => list.filter((i) => i.state === 'OPEN')), issue: ({ number }) => list.find((i) => i.number === Number(number)) ?? null, list,
  };
  for (let number = 1; number <= count; number++) {
    list.push({
      __typename: 'Issue', id: `I${++ids}`, number, state: 'OPEN', title: `${name} issue ${number}`, body: 'Text', createdAt: '2026-01-01', updatedAt: '2026-01-01', lastEditedAt: null, author: null,
      get url() { return `https://github.com/${repo.nameWithOwner}/issues/${number}`; },
      labels: connection(() => []), comments: connection(() => []),
      timelineItems: connection(() => [{ __typename: 'CrossReferencedEvent', source: { __typename: 'PullRequest', number: 90, title: 'Fix', state: 'OPEN', isDraft: false, mergedAt: null,
        url: `https://github.com/${repo.nameWithOwner}/pull/90`, repository: { nameWithOwner: repo.nameWithOwner } } }]),
    });
  }
  gh.repos.set(name.toLowerCase(), repo);
  return repo;
}
/** GitHub answers to the old one with the renamed repository, until something else takes the name. */
function rename(repo, name) { repo.nameWithOwner = name; gh.repos.set(name.toLowerCase(), repo); }

function service(names, db = openDb(':memory:')) {
  const m = { id: 'pc', projects: new Map() };
  const setProjects = (list) => { m.projects = new Map(list.map((n) => [n.toLowerCase(), { owner: n.split('/')[0], name: n.split('/')[1], projectId: n }])); };
  setProjects(names);
  const sorted = [];
  const classify = async (repo, issues) => { sorted.push(...issues.map((i) => `${repo}#${i.number}`)); return new Map(issues.map((i) => [i.number, { c: 3, summary: i.title }])); };
  const machines = { localId: 'pc', refresh: async () => {}, all: () => [m], get: () => m, read: async () => { throw new Error('offline'); } };
  const s = createSync({ db, machines, onChange() {}, classify });
  const jobs = createJobs({ db, machines, onChange() {}, tellOrchestrator: async () => {} });
  return {
    db, jobs, m, sorted, setProjects,
    // The sort is not awaited by a sync, so run it to the end here.
    sync: async () => { await s.sync(); while (s.status.sorting) await new Promise(setImmediate); await s.sort(); return s.status.errors; },
    open: () => db.prepare('SELECT id FROM issues WHERE open = 1 ORDER BY id').all().map((r) => r.id),
    row: (id) => db.prepare('SELECT * FROM issues WHERE id = ?').get(id),
    job: (issue, state) => db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at) VALUES (?, ?, 1, 1)").run(issue, state).lastInsertRowid,
    jobsOf: (id) => db.prepare('SELECT id FROM jobs WHERE issue_id = ? ORDER BY id').all(id).map((r) => r.id),
  };
}

test('after a rename each issue is listed once, with its decisions, sorting and jobs', async () => {
  const repo = addRepo('example/old', 4);
  const s = service(['example/old']);
  assert.deepEqual(await s.sync(), []);
  s.db.exec("UPDATE issues SET later = 1 WHERE number = 1");
  repo.list[3].state = 'CLOSED';
  await s.sync();
  const [past, live, closed] = [s.job('example/old#2', 'done'), s.job('example/old#2', 'running'), s.job('example/old#4', 'done')];
  s.sorted.length = 0;
  rename(repo, 'example/new');
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await s.sync(), []);
    assert.deepEqual(s.open(), ['example/new#1', 'example/new#2', 'example/new#3']);
  }
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM issues').get().n, 4);
  assert.deepEqual([1, 2, 3].map((n) => s.row(`example/new#${n}`).later), [1, 0, 0]);
  assert.deepEqual(s.sorted, [], 'a rename alone sorts nothing again');
  assert.equal(JSON.parse(s.row('example/new#1').ai).summary, 'example/old issue 1');
  assert.deepEqual(s.jobsOf('example/new#2'), [past, live]);
  assert.deepEqual(s.jobsOf('example/new#4'), [closed]);
  // A closed issue is not read again, so its address must have been moved with it.
  assert.equal(JSON.parse(s.row('example/new#4').data).url, 'https://github.com/example/new/issues/4');
  await assert.rejects(s.jobs.approve('example/new#2', { pick: null }), /UNIQUE/);
  assert.equal(s.jobs.issue(s.jobs.get(live)).title, 'example/old issue 2');
});

test('a rename is noticed when every machine already uses the new name', async () => {
  const repo = addRepo('example/old', 2);
  const s = service(['example/old']);
  await s.sync();
  rename(repo, 'example/new');
  s.setProjects(['example/new']);
  assert.deepEqual(await s.sync(), []);
  assert.deepEqual(s.open(), ['example/new#1', 'example/new#2']);
  rename(repo, 'example/New');
  assert.deepEqual(await s.sync(), []);
  assert.deepEqual(s.open(), ['example/New#1', 'example/New#2']);
});

test('issues already listed twice by an earlier version are brought together', async () => {
  for (const order of [['example/old', 'example/new'], ['example/new', 'example/old']]) {
    const repo = addRepo('example/old', 3);
    const s = service(['example/old']);
    await s.sync();
    s.db.exec('DROP TABLE repos');
    s.db.exec('CREATE TABLE repos (github_id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    s.db.exec("INSERT INTO issues (id, repo, number, data, hash) SELECT 'example/new#' || number, 'example/new', number, data, hash FROM issues");
    s.db.exec("UPDATE issues SET later = 1 WHERE id = 'example/old#1'");
    const past = s.job('example/old#1', 'done');
    const both = [s.job('example/old#2', 'running'), s.job('example/new#2', 'queued')];
    s.sorted.length = 0;
    rename(repo, 'example/new');
    s.setProjects(order);
    assert.deepEqual(await s.sync(), []);
    assert.deepEqual(s.open(), ['example/new#1', 'example/new#2', 'example/new#3']);
    assert.equal(s.row('example/new#1').later, 1);
    assert.deepEqual(s.jobsOf('example/new#1'), [past]);
    assert.ok(s.row('example/new#3').ai);
    // Two unfinished jobs cannot share an issue, so the older stays supervised where it is until it ends.
    assert.deepEqual([s.jobsOf('example/old#2'), s.jobsOf('example/new#2')], [[both[0]], [both[1]]]);
    assert.ok(s.jobs.issue(s.jobs.get(both[0])));
    s.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(both[0]);
    await s.sync();
    assert.deepEqual(s.jobsOf('example/new#2'), both);
    const total = () => s.db.prepare('SELECT total_changes() AS n').get().n;
    const settled = total();
    await s.sync();
    assert.equal(total(), settled, 'later syncs write nothing');
    gh.repos.clear();
  }
});

test('a new repository under the old one does not take over the renamed one', async () => {
  const first = addRepo('example/old', 2);
  const s = service(['example/old']);
  await s.sync();
  s.db.exec('UPDATE issues SET later = 1');
  const job = s.job('example/old#1', 'running');
  rename(first, 'example/new');
  const second = addRepo('example/old', 1);
  assert.deepEqual(await s.sync(), []);
  assert.equal(s.row('example/old#1').later, 0);
  assert.equal(JSON.parse(s.row('example/old#1').data).title, second.list[0].title);
  assert.deepEqual([s.row('example/new#1').later, s.jobsOf('example/new#1')], [1, [job]]);
  s.setProjects(['example/old', 'example/new']);
  assert.deepEqual(await s.sync(), []);
  assert.deepEqual(s.open(), ['example/new#1', 'example/new#2', 'example/old#1']);
});

test('when GitHub cannot say where the earlier repository went, nothing is changed and the next sync finishes it', async () => {
  const first = addRepo('example/old', 2);
  const s = service(['example/old']);
  await s.sync();
  const rows = () => s.db.prepare('SELECT * FROM issues').all();
  const was = rows();
  rename(first, 'example/new');
  addRepo('example/old', 1);
  gh.before = (q) => (/node\(id/.test(q) ? 'cut' : undefined);
  assert.equal((await s.sync()).length, 1);
  assert.deepEqual(rows(), was);
  gh.before = null;
  assert.deepEqual(await s.sync(), []);
  assert.deepEqual(s.open(), ['example/new#1', 'example/new#2', 'example/old#1']);
});

test('two repositories that exchange names are left alone and reported', async () => {
  const [a, b] = [addRepo('example/a', 2), addRepo('example/b', 1)];
  const s = service(['example/a', 'example/b']);
  await s.sync();
  const was = s.db.prepare('SELECT * FROM issues').all();
  rename(a, 'example/b'); rename(b, 'example/a');
  assert.equal((await s.sync()).length, 2);
  assert.deepEqual(s.db.prepare('SELECT * FROM issues').all(), was);
});

test('a repository deleted and made again keeps syncing under its name', async () => {
  addRepo('example/old', 2);
  const s = service(['example/old']);
  await s.sync();
  addRepo('example/old', 1);
  assert.deepEqual(await s.sync(), []);
  assert.deepEqual(s.open(), ['example/old#1']);
});

test('a job read before a rename still finds its issue afterwards', async () => {
  const repo = addRepo('example/old', 1);
  const s = service(['example/old']);
  await s.sync();
  const held = s.jobs.get(Number(s.job('example/old#1', 'queued')));
  rename(repo, 'example/new');
  await s.sync();
  assert.equal(held.issue_id, 'example/old#1');
  assert.equal(s.jobs.issue(held).number, 1);
});

test('a database from before ids were kept opens unchanged and gains them on the first sync', async () => {
  addRepo('example/old', 2);
  const s = service(['example/old']);
  await s.sync();
  const was = s.db.prepare('SELECT * FROM issues').all();
  s.db.exec('DELETE FROM repos');
  await s.sync();
  assert.deepEqual(s.db.prepare('SELECT * FROM issues').all(), was);
  assert.equal(s.db.prepare('SELECT name FROM repos').get().name, 'example/old');
  for (const r of was) assert.equal(r.hash, issueHash(JSON.parse(r.data)));
});

test('a learned name lasts only while its project points at the same repository', () => {
  const project = (name, projectId = 'p') => ({ owner: 'o', name, projectId });
  const had = new Map([['o/old', project('old')], ['o/new', project('old')]]);
  assert.deepEqual([...keepLearned(had, new Map([['o/old', project('old')]])).keys()], ['o/old', 'o/new']);
  assert.deepEqual([...keepLearned(had, new Map([['o/other', project('other')]])).keys()], ['o/other']);
  assert.deepEqual([...keepLearned(had, new Map([['o/old', project('old', 'q')]])).keys()], ['o/old']);
});
