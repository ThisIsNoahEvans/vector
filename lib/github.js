import { appPlatform } from './platform.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { originUrl } from './remotes.js';
import { run } from './run.js';

const T3 = process.env.T3CODE_HOME || join(homedir(), '.t3');
const T3_DB = process.env.T3_DB || join(T3, 'userdata/statev2.sqlite');
const scratchRoot = join(T3, 'scratch');

function t3Projects() {
  const db = new DatabaseSync(T3_DB, { readOnly: true });
  let rows;
  try {
    rows = db.prepare('SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL').all();
  } finally { db.close(); }
  return rows;
}

/** This PC's T3 projects that live on GitHub: one per repo, preferring a real checkout over a scratch copy. */
export async function localProjects() {
  const byRepo = new Map();
  const projects = t3Projects();
  const urls = new Map();
  const queue = [...projects];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let p = queue.shift(); p; p = queue.shift()) try { urls.set(p, await originUrl(p.workspace_root)); } catch { /* no checkout or no origin */ }
  }));
  for (const p of projects) {
    const m = urls.get(p)?.match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/);
    if (!m) continue;
    const key = `${m[1]}/${m[2]}`.toLowerCase();
    const scratch = p.workspace_root.startsWith(scratchRoot + '/') || p.workspace_root.includes('/.t3/scratch/');
    if (byRepo.has(key) && scratch) continue;
    byRepo.set(key, { owner: m[1], name: m[2], projectId: p.project_id, title: p.title, root: p.workspace_root });
  }
  return byRepo;
}

/** T3's "No project" project, where threads that span repos live. */
export function scratchProject() {
  const p = t3Projects().find((x) => x.workspace_root === scratchRoot || x.workspace_root.endsWith('/.t3/scratch'));
  if (!p) throw new Error('T3 has no "No project" project');
  return p.project_id;
}

/** For queries only: a call that runs out of time is abandoned, so a mutation could be repeated. */
async function graphql(query, variables) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(variables)) {
    if (v == null) continue;
    args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  }
  return JSON.parse(await run('gh', args, { readOnly: true })).data;
}

const LINKED = `timelineItems(last: 30, itemTypes: [CROSS_REFERENCED_EVENT]) { nodes { ... on CrossReferencedEvent {
  source { ... on PullRequest { number title state isDraft url mergedAt repository { nameWithOwner } } } } } }`;

const REPO = 'id nameWithOwner description primaryLanguage { name } hasIssuesEnabled defaultBranchRef { name } root: object(expression: "HEAD:") { ... on Tree { entries { name } } }';
const FULL = `number state title body url createdAt updatedAt lastEditedAt author { login }
  labels(first: 20) { nodes { name } }
  comments(last: 4) { totalCount nodes { author { login } body createdAt lastEditedAt } } ${LINKED}`;
// Everything fingerprint() reads, and no long text.
const LIGHT = `number title updatedAt lastEditedAt labels(first: 20) { nodes { name } }
  comments(last: 4) { totalCount nodes { createdAt lastEditedAt } }
  timelineItems(last: 30, itemTypes: [CROSS_REFERENCED_EVENT]) { nodes { ... on CrossReferencedEvent {
    source { ... on PullRequest { title state isDraft url } } } } }`;

/** Changes whenever a visible part of an issue does. updatedAt is only one input: a linked pull request can change without it. */
const fingerprint = (n) => createHash('sha256').update(JSON.stringify([
  n.title, n.updatedAt, n.lastEditedAt, n.labels.nodes.map((l) => l.name),
  n.comments.totalCount, n.comments.nodes.map((c) => [c.createdAt, c.lastEditedAt]),
  n.timelineItems.nodes.map(({ source: s }) => s?.url && [s.url, s.title, s.state, s.isDraft]),
])).digest('base64');

// GitHub charges a query (1 + 3 per issue) / 100 points, rounded, so 49 issues cost one point and 50 cost two.
const PAGE = 49;
const FULL_EVERY = 23 * 3600_000;
const copies = new Map();

async function* issuePages({ owner, name }, first, fields) {
  let cursor = null;
  do {
    const { repository } = await graphql(`query($owner: String!, $name: String!, $cursor: String) {
      repository(owner: $owner, name: $name) { ${REPO}
        issues(states: OPEN, first: ${first}, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
          pageInfo { hasNextPage endCursor } nodes { ${fields} } } } }`, { owner, name, cursor });
    yield repository;
    cursor = repository.issues.pageInfo.hasNextPage ? repository.issues.pageInfo.endCursor : null;
  } while (cursor);
}

async function readAll(p) {
  const issues = new Map();
  let meta;
  for await (const repository of issuePages(p, PAGE, FULL)) {
    meta = repository;
    for (const n of repository.issues.nodes) issues.set(n.number, { fingerprint: fingerprint(n), issue: shape(n, repository) });
  }
  return { meta, issues, fullAt: Date.now() };
}

/** A light list, then full copies of the issues that differ from `old`. Undefined when reading everything is simpler. */
async function readChanged(p, old) {
  const issues = new Map();
  const changed = [];
  let meta;
  for await (const repository of issuePages(p, old.issues.size > PAGE ? 100 : PAGE, LIGHT)) {
    meta = repository;
    // Another repository can take over a name, and a rename changes every URL.
    if (meta.id !== old.meta.id || meta.nameWithOwner !== old.meta.nameWithOwner) return;
    for (const n of repository.issues.nodes) {
      const had = old.issues.get(n.number);
      issues.set(n.number, had);
      if (had?.fingerprint !== fingerprint(n)) changed.push(n.number);
    }
    if (changed.length * 2 > issues.size) return;
  }
  for (let i = 0; i < changed.length; i += PAGE) {
    const numbers = changed.slice(i, i + PAGE);
    const { repository } = await graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
      id nameWithOwner ${numbers.map((n) => `i${n}: issue(number: ${n}) { ${FULL} }`).join('\n')} } }`, { owner: p.owner, name: p.name });
    if (repository.id !== meta.id || repository.nameWithOwner !== meta.nameWithOwner) throw new Error('The repository changed while it was being read');
    for (const number of numbers) {
      const n = repository[`i${number}`];
      if (!n?.state) throw new Error(`GitHub did not return #${number}`);
      // The fingerprint comes from this copy, not the light list, so a stale copy is read again next time.
      if (n.state === 'OPEN') issues.set(number, { fingerprint: fingerprint(n), issue: shape(n, meta) });
      else issues.delete(number);
    }
  }
  return { meta, issues, fullAt: old.fullAt };
}

/** Every open issue, whole. After the first read only issues that changed are downloaded, with a full read at least daily. */
export async function openIssues(p) {
  const key = `${p.owner}/${p.name}`.toLowerCase();
  const old = copies.get(key);
  let now;
  try {
    if (old && Date.now() - old.fullAt < FULL_EVERY) now = await readChanged(p, old);
    now ??= await readAll(p);
  } catch (e) {
    copies.delete(key); // The next sync reads this repository in full.
    throw e;
  }
  copies.set(key, now);
  const base = now.meta.defaultBranchRef?.name ?? 'main';
  const appOs = appPlatform(now.meta.nameWithOwner, now.meta);
  return { id: now.meta.id, repo: now.meta.nameWithOwner, base, issues: [...now.issues.values()].map(({ issue }) => ({ ...issue, appOs, base })) };
}

/** The name a repository has now, from the id that a rename does not change. Null if GitHub no longer has it. */
export async function repoName(id) {
  try {
    const { node } = await graphql(`query($id: ID!) { node(id: $id) { ... on Repository { nameWithOwner } } }`, { id });
    return node?.nameWithOwner ?? null;
  } catch (e) {
    if (/"type":\s*"NOT_FOUND"/.test(e.stdout)) return null;
    throw e; // Not an answer, so say nothing about the repository.
  }
}

export function shape(n, repository) {
  const prs = new Map();
  for (const { source } of n.timelineItems.nodes) {
    if (!source?.number) continue;
    prs.set(source.url, { number: source.number, title: source.title, state: source.isDraft && source.state === 'OPEN' ? 'DRAFT' : source.state, url: source.url });
  }
  return {
    appOs: appPlatform(repository.nameWithOwner ?? '', repository),
    number: n.number, title: n.title, body: n.body, url: n.url, createdAt: n.createdAt, updatedAt: n.updatedAt,
    labels: n.labels.nodes.map((l) => l.name), commentCount: n.comments.totalCount,
    comments: n.comments.nodes.map((c) => ({ author: c.author?.login ?? 'ghost', body: c.body, at: c.createdAt })),
    prs: [...prs.values()], base: repository.defaultBranchRef?.name ?? 'main',
  };
}

/** Marks a hash made by issueHash as it is now. Change it when what the hash covers changes, and see openDb. */
export const HASH_VERSION = '2:';
/** Everything buildPrompt tells the classifier about an issue. Unchanged hash means no re-read. */
export const issueHash = (i) => HASH_VERSION + createHash('sha256')
  .update(JSON.stringify([i.title, i.body, [...i.labels].sort(), i.comments.slice(-3).map((c) => [c.at, c.body]), i.prs.map((p) => [p.url, p.state, p.title])])).digest('hex');

/** Fresh copy for the reading pane. bodyHTML is rendered and sanitised by GitHub. */
export async function issueDetail(repo, number) {
  const [owner, name] = repo.split('/');
  const { repository: { issue } } = await graphql(`query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { issue(number: $number) {
      state stateReason bodyHTML
      comments(last: 50) { totalCount nodes { author { login } bodyHTML createdAt url } } } } }`, { owner, name, number });
  return {
    state: issue.state, stateReason: issue.stateReason, bodyHTML: issue.bodyHTML, commentCount: issue.comments.totalCount,
    comments: issue.comments.nodes.map((c) => ({ author: c.author?.login ?? 'ghost', html: c.bodyHTML, at: c.createdAt, url: c.url })),
  };
}

export async function issueState(repo, number) {
  return JSON.parse(await run('gh', ['api', `repos/${repo}/issues/${number}`], { readOnly: true })).state;
}

export const comment = (repo, number, body) =>
  run('gh', ['api', `repos/${repo}/issues/${number}/comments`, '--input', '-'], { input: JSON.stringify({ body }) });

export const CLOSE_REASONS = ['completed', 'not_planned', 'duplicate'];

export async function closeIssue(repo, number, reason) {
  if (!CLOSE_REASONS.includes(reason)) throw new Error('Unknown close reason');
  await run('gh', ['api', '-X', 'PATCH', `repos/${repo}/issues/${number}`, '--input', '-'],
    { input: JSON.stringify({ state: 'closed', state_reason: reason }) });
}

export const reopenIssue = (repo, number) =>
  run('gh', ['api', '-X', 'PATCH', `repos/${repo}/issues/${number}`, '--input', '-'], { input: JSON.stringify({ state: 'open' }) });

export async function merged(repo, number) {
  return JSON.parse(await run('gh', ['api', `repos/${repo}/pulls/${number}`], { readOnly: true })).merged === true;
}
