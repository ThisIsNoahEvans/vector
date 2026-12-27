import { appPlatform } from './platform.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
  for (const p of t3Projects()) {
    let url;
    try { url = (await run('git', ['-C', p.workspace_root, 'remote', 'get-url', 'origin'], { readOnly: true })).trim(); } catch { continue; }
    const m = url.match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/);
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

export async function openIssues({ owner, name }) {
  const issues = [];
  let cursor = null;
  let meta;
  do {
    const { repository } = await graphql(`query($owner: String!, $name: String!, $cursor: String) {
      repository(owner: $owner, name: $name) {
        nameWithOwner description primaryLanguage { name } hasIssuesEnabled defaultBranchRef { name }
        root: object(expression: "HEAD:") { ... on Tree { entries { name } } }
        issues(states: OPEN, first: 50, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
          pageInfo { hasNextPage endCursor }
          nodes { number title body url createdAt updatedAt author { login }
            labels(first: 20) { nodes { name } }
            comments(last: 4) { totalCount nodes { author { login } body createdAt } } ${LINKED} }
        } } }`, { owner, name, cursor });
    meta = repository;
    for (const n of repository.issues.nodes) issues.push(shape(n, repository));
    cursor = repository.issues.pageInfo.hasNextPage ? repository.issues.pageInfo.endCursor : null;
  } while (cursor);
  return { repo: meta.nameWithOwner, base: meta.defaultBranchRef?.name ?? 'main', issues };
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

/** What the classifier's answer depends on. Unchanged hash means no re-read. */
export const issueHash = (i) => createHash('sha256')
  .update(JSON.stringify([i.title, i.body, i.commentCount, i.prs.map((p) => [p.url, p.state])])).digest('hex');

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
