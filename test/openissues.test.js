import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { connection, fakeGitHub } from './fake-github.js';
import { openDb } from '../lib/db.js';
import { shape } from '../lib/github.js';
import { createSync } from '../lib/sync.js';

let clock = Date.parse('2026-01-01T00:00:00Z');
const tick = () => new Date(clock += 1000).toISOString();
const DAY = 24 * 3600_000;
let ids = 0;

function random(seed) {
  const next = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  next.int = (n) => Math.floor(next() * n);
  next.of = (list) => list[next.int(list.length)];
  return next;
}

function addRepo(gh, name, count) {
  const issues = [];
  const repo = {
    __typename: 'Repository', id: `R${++ids}`, nameWithOwner: name, description: '', primaryLanguage: null, hasIssuesEnabled: true,
    defaultBranchRef: { name: 'main' }, object: { __typename: 'Tree', entries: [{ name: 'src' }] }, all: issues,
    issues: connection(() => issues.filter((i) => i.state === 'OPEN').reverse()),
    issue: ({ number }) => issues.find((i) => i.number === Number(number)) ?? null,
  };
  gh.repos.set(name.toLowerCase(), repo);
  for (let i = 0; i < count; i++) addIssue(repo);
  return repo;
}

function addIssue(repo) {
  const number = (repo.all.at(-1)?.number ?? 0) + 1;
  const at = tick();
  const i = {
    __typename: 'Issue', id: `I${++ids}`, number, state: 'OPEN', title: `Issue ${number}`, body: 'Body text. '.repeat(30), url: `https://git.invalid/${repo.nameWithOwner}/${number}`,
    createdAt: at, updatedAt: at, lastEditedAt: null, author: { login: 'someone' }, names: ['bug', 'ui'], said: [], links: [],
    labels: connection(() => i.names.map((name) => ({ name }))), comments: connection(() => i.said), timelineItems: connection(() => i.links),
  };
  repo.all.push(i);
  return i;
}
const say = (i) => i.said.push({ author: { login: 'someone' }, body: `Said ${++ids}`, createdAt: tick(), lastEditedAt: null });
const link = (i) => i.links.push({ __typename: 'CrossReferencedEvent', source: {
  __typename: 'PullRequest', number: ++ids, title: `Fix ${ids}`, state: 'OPEN', isDraft: true, url: `https://git.invalid/pull/${ids}`, mergedAt: null, repository: { nameWithOwner: 'a/b' } } });

// None of these touch updatedAt: the test decides that separately, because GitHub does not document which edits do.
const EDITS = {
  body: (i) => { i.body += ` edit ${++ids}`; i.lastEditedAt = tick(); },
  title: (i) => { i.title = `Title ${++ids}`; },
  addLabel: (i) => { i.names = [...i.names, `label-${++ids}`].slice(-25); },
  renameLabel: (i) => { i.names = i.names.with(0, `renamed-${++ids}`); },
  removeLabel: (i) => { if (i.names.length > 1) i.names = i.names.slice(1); },
  comment: say,
  editComment: (i) => { const c = i.said.at(-1); if (c) { c.body += ' edited'; c.lastEditedAt = tick(); } },
  deleteComment: (i) => { i.said.pop(); },
  deleteOldComment: (i) => { if (i.said.length > 4) i.said.shift(); },
  replaceComment: (i) => { if (i.said.pop()) say(i); },
  link,
  issueLink: (i) => { i.links.push({ __typename: 'CrossReferencedEvent', source: { __typename: 'Issue' } }); },
  mergePr: (i) => { const l = i.links.at(-1); if (l) l.source.state = 'MERGED'; },
  readyPr: (i) => { const l = i.links.at(-1); if (l) l.source.isDraft = false; },
  renamePr: (i) => { const l = i.links.at(-1); if (l) l.source.title = `PR ${++ids}`; },
  close: (i) => { i.state = 'CLOSED'; },
  reopen: (i, repo) => { const c = repo.all.find((x) => x.state === 'CLOSED'); if (c) c.state = 'OPEN'; },
  transfer: (i, repo) => { repo.all.splice(repo.all.indexOf(i), 1); },
  open: (i, repo) => { link(addIssue(repo)); },
};
const REPO_EDITS = {
  branch: (r) => { r.defaultBranchRef = { name: `main-${++ids}` }; },
  platform: (r) => { r.object.entries = r.object.entries.length > 1 ? [{ name: 'src' }] : [{ name: 'src' }, { name: 'App.xcodeproj' }]; },
};

/** The real sync over its own database. */
function service(names) {
  const db = openDb(':memory:');
  // Already sorted, so no classifier runs.
  db.exec('CREATE TRIGGER sorted_i AFTER INSERT ON issues BEGIN UPDATE issues SET ai_hash = hash WHERE id = NEW.id; END');
  db.exec('CREATE TRIGGER sorted_u AFTER UPDATE OF hash ON issues BEGIN UPDATE issues SET ai_hash = hash WHERE id = NEW.id; END');
  const projects = new Map(names.map((n) => [n.toLowerCase(), { owner: n.split('/')[0], name: n.split('/')[1] }]));
  const s = createSync({ db, machines: { refresh: async () => {}, all: () => [{ projects }] }, onChange() {} });
  return {
    sync: async () => { await s.sync(); return s.status.errors; },
    stored: () => db.prepare('SELECT id, data, hash FROM issues WHERE open = 1 ORDER BY id').all().map((r) => ({ ...r })),
  };
}

let copy = 0;
/** What a service that has just restarted, so reads everything, would store. */
async function wholeRead(gh, names) {
  const before = gh.before;
  gh.before = null;
  const { openIssues, issueHash } = await import(`../lib/github.js?copy=${++copy}`);
  const rows = [];
  for (const n of names) {
    const { repo, issues } = await openIssues({ owner: n.split('/')[0], name: n.split('/')[1] });
    for (const i of issues) rows.push({ id: `${repo}#${i.number}`, data: JSON.stringify(i), hash: issueHash(i) });
  }
  gh.before = before;
  return rows.sort((a, b) => (a.id < b.id ? -1 : 1));
}

let gh;
test.beforeEach(() => { gh = fakeGitHub(); mock.method(Date, 'now', () => clock); });
test.afterEach(() => { gh.restore(); mock.restoreAll(); });

const queries = () => { const seen = []; gh.before = (q) => { seen.push(q); }; return seen; };
const isFull = (q) => /issues\(/.test(q) && /\bbody\b/.test(q);
const byNumber = (q) => /issue\(number/.test(q);

for (const [what, edit] of Object.entries({ ...EDITS, ...REPO_EDITS })) {
  test(`${what} is noticed when updatedAt stays the same`, async () => {
    const name = `edits/${what}`;
    const repo = addRepo(gh, name, 60);
    const i = repo.all[30];
    for (let k = 0; k < 6; k++) say(i);
    link(i); repo.all[3].state = 'CLOSED';
    const s = service([name]);
    assert.deepEqual(await s.sync(), []);
    const before = s.stored();
    if (what in EDITS) edit(i, repo); else edit(repo);
    const seen = queries();
    assert.deepEqual(await s.sync(), []);
    assert.equal(seen.some(isFull), false);
    assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
    if (what !== 'issueLink') assert.notDeepEqual(s.stored(), before);
  });
}

test('random edits, failures and restarts of a read: the store always matches a full sync', async () => {
  const names = ['fuzz/one', 'fuzz/two', 'fuzz/three', 'fuzz/empty'];
  const rnd = random(7);
  const repos = names.map((n, k) => addRepo(gh, n, [130, 48, 7, 0][k]));
  const s = service(names);
  assert.deepEqual(await s.sync(), []);
  let failed = 0;
  let light = 0;
  for (let round = 0; round < 150; round++) {
    clock += 600_000;
    const heavy = rnd() < 0.05;
    for (const repo of repos) for (let k = heavy ? repo.all.length : rnd.int(4); k > 0; k--) {
      const open = repo.all.filter((i) => i.state === 'OPEN');
      // Mostly the newest and oldest issues, so page edges are exercised.
      const i = open.length ? rnd.of(rnd() < 0.3 ? open.slice(-3) : open) : addIssue(repo);
      const what = rnd.of(Object.keys(heavy ? { body: 1, comment: 1, addLabel: 1 } : EDITS));
      EDITS[what](i, repo);
      if (rnd() < 0.5) i.updatedAt = tick();
    }
    if (rnd() < 0.05) REPO_EDITS[rnd.of(Object.keys(REPO_EDITS))](rnd.of(repos));
    const before = s.stored();
    const fail = rnd() < 0.2;
    gh.before = (q) => { if (!isFull(q)) light++; return fail && rnd() < 0.4 ? rnd.of(['drop', 'cut', 'errors']) : undefined; };
    const errors = await s.sync();
    failed += errors.length;
    const broken = errors.map((e) => e.split(':')[0]);
    const want = [...before.filter((r) => broken.includes(r.id.split('#')[0])),
      ...await wholeRead(gh, names.filter((n) => !broken.includes(n)))].sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(s.stored(), want, `round ${round}`);
  }
  assert.ok(failed > 10 && light > 400, `failed ${failed}, light ${light}`);
});

test('changes that land during a read are never mixed into one issue, and are caught by the next sync', async () => {
  const name = 'race/repo';
  const rnd = random(11);
  const repo = addRepo(gh, name, 120);
  const s = service([name]);
  await s.sync();
  const real = new Set();
  const remember = async () => { for (const r of await wholeRead(gh, [name])) real.add(r.data); };
  await remember();
  for (let round = 0; round < 40; round++) {
    clock += 600_000;
    const change = () => {
      const i = rnd.of(repo.all.filter((x) => x.state === 'OPEN'));
      EDITS[rnd.of(Object.keys(EDITS))](i, repo);
    };
    // Each state GitHub was in, worked out ahead because the reference read is asynchronous.
    change(); await remember();
    let late = 0;
    const versions = [];
    gh.before = () => { if (late++ < 3) { change(); versions.push(storedForms(repo)); } };
    await s.sync();
    gh.before = null;
    for (const v of versions) for (const d of v) real.add(d);
    for (const r of s.stored()) assert.ok(real.has(r.data), `round ${round}: ${r.id} was never like this on GitHub`);
    await s.sync();
    assert.deepEqual(s.stored(), await wholeRead(gh, [name]), `round ${round}`);
    await remember();
  }
});

/** Every open issue as it would be stored right now. */
function storedForms(repo) {
  const meta = { nameWithOwner: repo.nameWithOwner, description: '', primaryLanguage: null, root: repo.object, defaultBranchRef: repo.defaultBranchRef };
  return repo.all.filter((i) => i.state === 'OPEN').map((i) => JSON.stringify(shape({ ...i, labels: i.labels({ first: 20 }), comments: i.comments({ last: 4 }),
    timelineItems: { nodes: i.timelineItems({ last: 30 }).nodes.map(({ source }) => ({ source: source.number ? source : {} })) } }, meta)));
}

for (const how of ['drop', 'cut', 'null', 'errors']) {
  test(`a second step that fails (${how}) keeps the old data, closes nothing and recovers`, async () => {
    const name = `fail/${how}`;
    const repo = addRepo(gh, name, 160);
    const s = service([name]);
    await s.sync();
    const before = s.stored();
    // Two requests are needed for these; the first succeeds and the second fails.
    for (const i of repo.all.filter((x) => x.number % 3 === 0).concat(repo.all.slice(1, 2))) EDITS.body(i);
    let k = 0;
    gh.before = (q) => (byNumber(q) && ++k === 2 ? how : undefined);
    assert.equal((await s.sync()).length, 1);
    assert.equal(k, 2);
    assert.deepEqual(s.stored(), before);
    const seen = queries();
    assert.deepEqual(await s.sync(), []);
    assert.ok(seen.every(isFull));
    assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
  });
}

test('an edit GitHub does not show in the light list is picked up by the daily full read', async () => {
  const name = 'daily/repo';
  const repo = addRepo(gh, name, 60);
  say(repo.all[5]);
  const s = service([name]);
  await s.sync();
  repo.all[5].said[0].body = 'Edited without a trace';
  await s.sync();
  assert.notDeepEqual(s.stored(), await wholeRead(gh, [name]));
  clock += DAY;
  const seen = queries();
  await s.sync();
  assert.ok(seen.every(isFull));
  assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
});

test('a stale copy in the second step is read again next time', async () => {
  const name = 'stale/repo';
  const repo = addRepo(gh, name, 60);
  const s = service([name]);
  await s.sync();
  const i = repo.all[9];
  const { body, lastEditedAt } = i;
  EDITS.body(i);
  const fresh = { body: i.body, lastEditedAt: i.lastEditedAt };
  gh.before = (q) => { if (byNumber(q)) Object.assign(i, { body, lastEditedAt }); };
  await s.sync();
  gh.before = null;
  Object.assign(i, fresh);
  await s.sync();
  assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
});

test('a renamed repository is read in full once', async () => {
  const name = 'move/old';
  const repo = addRepo(gh, name, 60);
  const s = service([name]);
  await s.sync();
  repo.nameWithOwner = 'move/new';
  gh.repos.set('move/new', repo);
  for (const i of repo.all) i.url = i.url.replace('old', 'new');
  await s.sync();
  assert.deepEqual(s.stored().filter((r) => r.id.startsWith('move/new')), await wholeRead(gh, ['move/new']));
  // The sync now knows the repository by both names and reads it twice at once. Neither read should be a full one.
  const seen = queries();
  await s.sync();
  assert.equal(seen.length, 2);
  assert.equal(seen.some(isFull), false);
});

test('another repository that takes over a name is not mixed up with the old one', async () => {
  const name = 'taken/repo';
  const repo = addRepo(gh, name, 60);
  const s = service([name]);
  await s.sync();
  const other = addRepo(gh, name, 60);
  other.all.forEach((i, k) => { i.updatedAt = i.createdAt = repo.all[k].createdAt; i.body = 'Other'; });
  await s.sync();
  assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
});

test('an issue that closes between the two steps is not stored as open', async () => {
  const name = 'closing/repo';
  const repo = addRepo(gh, name, 60);
  const s = service([name]);
  await s.sync();
  EDITS.body(repo.all[9]);
  gh.before = (q) => { if (byNumber(q)) repo.all[9].state = 'CLOSED'; };
  assert.deepEqual(await s.sync(), []);
  assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
});

test('an unchanged sync downloads little, and a mostly changed one goes back to the full query', async () => {
  const name = 'cost/repo';
  const repo = addRepo(gh, name, 200);
  const s = service([name]);
  await s.sync();
  const full = { ...gh };
  await s.sync();
  assert.ok((gh.bytes - full.bytes) * 2 < full.bytes);
  assert.ok(gh.calls - full.calls <= full.calls);
  for (const i of repo.all) EDITS.body(i);
  const seen = queries();
  await s.sync();
  assert.equal(seen.filter((q) => !isFull(q)).length, 1);
  assert.deepEqual(s.stored(), await wholeRead(gh, [name]));
});
