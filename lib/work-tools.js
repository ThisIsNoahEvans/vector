import { listWork } from './db.js';

const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false },
});
const string = { type: 'string', minLength: 1, maxLength: 256 };
export const workTools = [
  tool('overview', 'Vector work totals, waiting agents and host problems. Use list_issues and list_machines for details.'),
  tool('list_issues', 'Search synced open GitHub issues by title or reference. Filter by repository and queue. Returns up to 30 issues per page.',
    { query: string, repo: string, queue: { type: 'string', enum: ['review', 'later', 'approved'] }, offset: { type: 'integer', minimum: 0 } }),
  tool('issue_details', 'Read a synced issue, its classification, risks, linked pull requests and current worker. No writes.',
    { issue: { ...string, description: 'owner/repo#number from list_issues' } }, ['issue']),
];

export function createWorkTools(db, jobs, overview) {
  function issues() {
    const workers = new Map(jobs.live().map((j) => [j.issue_id, j]));
    return listWork(db, []).issues.map((i) => {
      const j = workers.get(i.id);
      return { id: i.id, title: i.title, repo: i.repo, url: i.url, severity: i.ai?.severity, type: i.ai?.type,
        queue: j ? 'approved' : i.later ? 'later' : 'review', job: j?.id, state: j?.state, updated: i.updatedAt };
    });
  }
  return {
    overview() {
      const { hosts, waiting, at } = overview();
      const work = issues();
      return { at, issues: { open: work.length, review: work.filter((i) => i.queue === 'review').length, later: work.filter((i) => i.queue === 'later').length },
        jobs: jobs.live().length, questions: jobs.live().filter((j) => j.state === 'needs_you').map((j) => j.id),
        waiting: waiting.map(({ pcId, threadId, title }) => ({ pcId, threadId, title })),
        hosts: hosts.map(({ id, name, status, problems }) => ({ id, name, status, problems })) };
    },
    list_issues({ query, repo, queue, offset = 0 }) {
      const filtered = issues().filter((i) => (!repo || i.repo.toLowerCase() === repo.toLowerCase()) && (!queue || queue === i.queue)
        && (!query || (i.id + ' ' + i.title).toLowerCase().includes(query.toLowerCase())));
      return { total: filtered.length, issues: filtered.slice(offset, offset + 30), nextOffset: filtered.length > offset + 30 ? offset + 30 : null };
    },
    issue_details({ issue }) {
      const row = db.prepare('SELECT data, ai, open, later FROM issues WHERE id = ?').get(issue);
      if (!row) throw new Error('No such issue');
      const { title, body, labels, prs, url } = JSON.parse(row.data);
      const j = jobs.live().find((j) => j.issue_id === issue);
      return { issue, title, url, open: Boolean(row.open), later: Boolean(row.later), body: body?.slice(0, 12000),
        labels, prs, classification: row.ai && JSON.parse(row.ai), job: j && { id: j.id, state: j.state, thread: j.link } };
    },
  };
}
