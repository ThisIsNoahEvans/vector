// Only approved, unfinished jobs in this run can join a worker.
export function linkedGroups(jobs, issueOf) {
  const groups = new Map(jobs.map(j => [j, [j]]));
  const open = jobs.filter(j => !['done', 'cancelled'].includes(j.state));
  const byIssue = new Map(open.map(j => [j.issue_id.toLowerCase(), j]));
  for (const job of open) {
    const issue = issueOf(job);
    const repo = job.issue_id.split('#')[0];
    const text = [issue.title, issue.body, ...((issue.comments ?? []).map(c => c.body))].join('\n');
    const refs = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b|(?<![\w/#])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi;
    for (const [, urlRepo, number, namedRepo, short] of text.matchAll(refs)) {
      const other = byIssue.get(((urlRepo || namedRepo || repo) + '#' + (number || short)).toLowerCase());
      if (!other || groups.get(job) === groups.get(other)) continue;
      const merged = [...groups.get(job), ...groups.get(other)];
      for (const member of merged) groups.set(member, merged);
    }
  }
  return [...new Set(jobs.map(j => groups.get(j)))].map(group => group.sort((a, b) => a.id - b.id));
}

// Shared workers consume one slot, even when several jobs report the same thread.
export function workers(jobs) {
  const seen = new Set();
  return jobs.filter(j => {
    if (!j.thread_id) return true;
    if (seen.has(j.thread_id)) return false;
    seen.add(j.thread_id);
    return true;
  });
}
