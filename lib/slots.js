import { readMarker } from './prompt.js';

const key = job => job.issue_id.split('#')[0].toLowerCase();
const held = job => /(?:granted.*slot|active (?:grant|.*slot))/i.test(job.detail);
const eligible = job => job.state === 'running' && !job.withdrawal_pending &&
  !/\b(?:pause[d]?|hold|withdrawn)\b/i.test(job.detail);

export const policy = 'Owner update replacing all previous Neon slot instructions. Triage automatically serializes merge through live verification. Neon handles exceptions only. Keep existing scope, reviews, pauses and owner decisions.';

// Single hub for every host. Reserve synchronously before delivery. A timeout
// cannot establish whether T3 accepted the message, so never expire a lock.
export async function dispatchSlots({ db, jobs, machines, enabled }) {
  const locks = () => db.prepare('SELECT * FROM deployment_locks').all();
  const live = jobs.live();
  for (const lock of locks()) {
    if (JSON.parse(lock.members).every(id => jobs.get(id)?.state === 'done'))
      db.prepare('DELETE FROM deployment_locks WHERE repo = ?').run(lock.repo);
  }
  const groups = [...Map.groupBy(live.filter(j => j.thread_id), j => j.thread_id).values()];
  groups.sort((a, b) => a[0].worker_changed - b[0].worker_changed || a[0].id - b[0].id);
  for (const group of groups) {
    const j = group[0];
    const id = j.thread_id;
    const turn = j.worker_run;
    if (!turn || !group.every(m => eligible(m) && m.worker_status === 'slot request' && m.worker_run === turn)) continue;
    const repos = [...new Set(group.map(key))];
    const conflicts = () => locks().some(l => {
      // A repository can be renamed while its deployment is in progress.
      const overlaps = repos.includes(l.repo) || JSON.parse(l.members).some(n => repos.includes(key(jobs.get(n))));
      return overlaps && (l.thread !== id || l.turn === turn || l.delivery !== 'sent');
    }) ||
      jobs.live().some(m => m.thread_id !== id && repos.includes(key(m)) && held(m));
    if (!enabled(j) || conflicts()) continue;
    const env = j.pick?.env ?? machines.localId;
    try {
      const { thread, text } = await machines.read(env, id);
      if (thread.threadId !== id || thread.latestRunId !== turn || thread.pendingRequestCount ||
          thread.archived || thread.archivedAt || thread.settled || thread.snoozed || thread.movedTo ||
          !['waiting', 'completed', 'idle'].includes(thread.status)) continue;
      const marker = readMarker(text);
      const match = marker?.detail.match(/^SLOT\s+https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\s+([a-f0-9]{40})$/i);
      if (marker?.state !== 'WAITING' || !match || !repos.includes(match[1].toLowerCase()) ||
          !thread.pullRequests?.some(p => p.number === Number(match[2]) && p.state === 'open' &&
            (p.repository?.toLowerCase() === match[1].toLowerCase() ||
             p.url?.toLowerCase() === marker.detail.split(/\s+/)[1].toLowerCase()))) continue;
      const current = jobs.live().filter(m => m.thread_id === id);
      if (!enabled(j) || conflicts() || current.length !== group.length ||
          !current.every(m => eligible(m) && group.some(old => old.id === m.id && old.issue_id === m.issue_id &&
            old.pick?.env === m.pick?.env && old.worker_snapshot === m.worker_snapshot))) continue;
      const members = JSON.stringify(group.map(m => m.id));
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const repo of repos) db.prepare('INSERT OR REPLACE INTO deployment_locks VALUES (?, ?, ?, ?, ?)').run(repo, id, turn, members, 'sending');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      await machines.queue(env, id, `${policy}
Automatic merge and deployment lock acquired for jobs ${members} in ${repos.join(', ')}. Request: ${marker.detail}.
Continue now. Check the current PR, head, latest base, reviews and all required checks yourself. If stale, merge the base, retest and watch CI. Never bypass a guard. This lock stays with your thread through checks and rollout, including subsequent turns. Only finish approved work in these repositories. Merge with a merge commit, deploy from the default branch, verify post-merge CI and live behaviour, comment with evidence, close every completed issue and clean up. If blocked report the specific exception. Only if no merge, deployment, rollback or CI watch remains in flight and the repository is safe for the next release, end with TRIAGE: BLOCKED RELEASED followed by the blocker. This surrenders the lock. You must request a new lock before further merges or deployments. When all these jobs are verified, settle yourself with t3_thread_organize and end with TRIAGE: DONE VERIFIED followed by the merged PR URL(s) on that line. Do not claim success for partial work.`);
      db.prepare("UPDATE deployment_locks SET delivery='sent' WHERE thread=? AND turn=?").run(id, turn);
    } catch (error) {
      console.warn('Automatic deployment lock for job', j.id, error.message);
    }
  }
}

// A settled thread can disappear from the recent list before the next scan.
// Check its final attestation directly and corroborate it against GitHub.
export async function finishDeployments({ db, jobs, machines, merged, enabled }) {
  for (const lock of db.prepare('SELECT DISTINCT thread, members FROM deployment_locks').all()) {
    const members = JSON.parse(lock.members).map(id => jobs.get(id)).filter(j => j?.state !== 'done');
    const j = members[0];
    if (!j || !enabled(j) || !members.every(m => eligible(m) && m.thread_id === lock.thread) ||
        !['settled unfinished', 'verify outcome', 'blocked'].includes(j.worker_status)) continue;
    try {
      const { thread, text } = await machines.read(j.pick?.env ?? machines.localId, lock.thread);
      if (thread.threadId !== lock.thread || thread.pendingRequestCount || thread.movedTo ||
          thread.latestRunId !== j.worker_run || !['completed', 'idle'].includes(thread.status)) continue;
      const marker = readMarker(text);
      if (marker?.state === 'BLOCKED' && /^RELEASED\s+./.test(marker.detail) &&
          !thread.pullRequests?.some(p => p.watching) && members.every(m => {
            const now = jobs.get(m.id);
            return enabled(now) && eligible(now) && now.thread_id === lock.thread && now.worker_run === thread.latestRunId;
          })) {
        db.prepare("DELETE FROM deployment_locks WHERE thread=? AND members=? AND delivery='sent'").run(lock.thread, lock.members);
        continue;
      }
      if (marker?.state !== 'DONE' || !marker.detail.startsWith('VERIFIED ')) continue;
      const urls = marker.detail.slice(9).trim().split(/\s+/);
      const prs = urls.map(url => url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i));
      if (prs.some(p => !p) || !members.every(m => prs.some(p => p[1].toLowerCase() === key(m)))) continue;
      let verified = true;
      for (const [, repo, number] of prs) if (!await merged(repo, number)) verified = false;
      if (verified) for (const m of members) await jobs.confirmDone(m, () => {
        const now = jobs.get(m.id);
        return enabled(m) && eligible(now) && now.thread_id === lock.thread && now.worker_run === m.worker_run;
      });
    } catch (error) {
      console.warn('Deployment verification for job', j.id, error.message);
    }
  }
}
