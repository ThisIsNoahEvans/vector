import { redact } from '../monitor/src/mcp/redact.js';
import { createAttention } from './attention.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Tells the owner's Grok bot when something needs them. Unsent items stay marked in the database, so a failed send is tried again. */
export function createNotifier({ db, jobs, publicUrl, botUrl = publicUrl, onChange, url = process.env.GROK_WEBHOOK, tokenFile = process.env.GROK_TOKEN_FILE || join(homedir(), '.devbotbearer') }) {
  const attention = url && createAttention(db);
  let error = null;
  const setError = (e) => { if (e !== error) { error = e; onChange(); } };

  async function post(payload) {
    const token = (await readFile(tokenFile, 'utf8')).trim();
    const res = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(payload, redact) });
    if (!res.ok) throw new Error(`The Grok bot answered ${res.status}`);
  }

  const how = () => ({
    page: publicUrl() ?? undefined,
    how_to_answer: `Tell the owner about this and wait for their reply. Pass on only what they say, never your own answer. Send it with the Vector MCP tool "answer" (job, message)${botUrl() ? `, or POST {"job": number, "message": "..."} to ${botUrl()}/hooks/answer with your Vector key as the bearer token` : ''}.`,
  });

  let sending = false;
  async function flush() {
    if (!url || sending) return;
    sending = true;
    try {
      const waiting = jobs.live().filter((j) => j.state === 'needs_you' && j.notified === 0);
      if (waiting.length) {
        await post({ source: 'issue-triage', type: 'needs_you', status: `${waiting.length} approved ${waiting.length > 1 ? 'issues need' : 'issue needs'} the owner`, questions: waiting.slice(0, 20).map(question), ...how() });
        for (const j of waiting.slice(0, 20)) db.prepare('UPDATE jobs SET notified = 1 WHERE id = ? AND detail IS ?').run(j.id, j.detail);
      }
      for (const r of db.prepare('SELECT * FROM runs WHERE report_sent = 0 OR notified = 0').all()) {
        if (r.report_sent === 0) {
          await post({ source: 'issue-triage', type: 'report', status: `Rundown for issue run ${r.id}`, report: r.report.slice(0, 12_000), page: publicUrl() ?? undefined });
          db.prepare('UPDATE runs SET report_sent = 1 WHERE id = ? AND report_at = ?').run(r.id, r.report_at);
        }
        if (r.notified === 0) {
          await post({ source: 'issue-triage', type: 'run_problem', status: r.note, page: publicUrl() ?? undefined });
          db.prepare('UPDATE runs SET notified = 1 WHERE id = ?').run(r.id);
        }
      }
      await attention.flush(post, publicUrl());
      setError(null);
    } catch (e) { setError(e.message); console.warn('grok:', e.message); } finally { sending = false; }
  }

  /** Send shortly, so questions asked together go as one message. */
  let soonTimer = null;
  function soon() { clearTimeout(soonTimer); soonTimer = setTimeout(flush, 4000); }

  const question = (j) => { const i = jobs.issue(j); return { job: j.id, issue: j.issue_id, title: i.title, question: j.detail, issue_url: i.url, thread_url: j.link ?? undefined }; };
  const test = () => { if (!url) throw new Error('No Grok webhook is set'); return post({ source: 'issue-triage', type: 'test', status: 'Vector is connected and will message you when a thread needs the owner. Nothing to do.', page: publicUrl() ?? undefined }); };
  return { record: (local, fleet) => attention?.record(local, fleet), flush, soon, test, question, status: () => ({ enabled: Boolean(url), error }) };
}
