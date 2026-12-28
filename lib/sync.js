import { openIssues, issueHash, repoName } from './github.js';
import { claudeEnv, classify as classifyIssues, NO_QUOTA } from './classify.js';

const BATCH = 9;
const PARALLEL = 6;
const MAX_TRIES = 3;
// The repo given first. Every id is repo#number, so the primary key finds its issues without reading the whole table ('$' follows '#').
const IN_REPO = "id > ?1 || '#' AND id < ?1 || '$' AND repo = ?1";

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => { while (queue.length) await fn(queue.shift()); }));
}

export function createSync({ db, machines, onChange, classify = classifyIssues,
  classifierEnv = classify === classifyIssues ? claudeEnv : () => undefined }) {
  const status = { syncing: false, lastSync: null, errors: [], sorting: 0 };
  let sorting = false;
  const titles = new Map(); // repo -> number -> its line in the classifier's list, kept only while sorting

  async function sync() {
    if (status.syncing) return;
    status.syncing = true; onChange();
    const errors = [];
    try {
      await machines.refresh({ full: true });
      const repos = new Map(machines.all().flatMap((m) => [...m.projects]));
      await pool([...repos], 8, async ([key, p]) => {
        try {
          const { id, repo, issues } = await openIssues(p);
          // GitHub answers with the current name when a machine still has the old one.
          if (repo.toLowerCase() !== key) for (const m of machines.all()) if (m.projects.has(key) && !m.projects.has(repo.toLowerCase())) m.projects.set(repo.toLowerCase(), m.projects.get(key));
          await freeName(repo, id);
          store(repo, issues, { id, asked: `${p.owner}/${p.name}` });
        } catch (e) { errors.push(`${p.owner}/${p.name}: ${e.message.slice(0, 200)}`); }
      });
      status.lastSync = Date.now();
    } catch (e) { errors.push(e.message); }
    status.errors = errors; status.syncing = false; onChange();
    void sort();
  }

  /** Every open issue in the repo as the classifier lists it. A sync, or the owner closing or reopening one, can change this between batches. */
  function openTitles(repo) {
    const open = db.prepare(`SELECT number FROM issues WHERE ${IN_REPO} AND open = 1 ORDER BY rowid`).all(repo);
    let known = titles.get(repo);
    if (!known || open.some((r) => !known.has(r.number))) {
      known = new Map(db.prepare(`SELECT number, data FROM issues WHERE ${IN_REPO} AND open = 1`).all(repo).map((r) => [r.number, `#${r.number} ${JSON.parse(r.data).title}`]));
      titles.set(repo, known);
    }
    return open.map((r) => known.get(r.number));
  }

  const otherHolder = (name, id) => db.prepare('SELECT * FROM repos WHERE name = ? COLLATE NOCASE AND github_id != ?').get(name, id);

  function transaction(fn) {
    db.exec('BEGIN');
    try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  /** Move a renamed repository's issues, open and closed, and their jobs to its new name. Nothing is deleted. */
  function rename(from, to) {
    titles.delete(from);
    const [was, is] = [from, to].map((r) => `https://github.com/${r}/`);
    const moved = (url) => (url?.startsWith(was) ? is + url.slice(was.length) : url);
    for (const r of db.prepare(`SELECT * FROM issues WHERE ${IN_REPO}`).all(from)) {
      const id = `${to}#${r.number}`;
      const there = db.prepare('SELECT ai FROM issues WHERE id = ?').get(id);
      if (!there || (r.ai && !there.ai)) {
        // The hash covers pull request addresses. Keeping it in step means a rename alone never sorts an issue again.
        const d = JSON.parse(r.data);
        const data = { ...d, url: moved(d.url), prs: d.prs.map((p) => ({ ...p, url: moved(p.url) })) };
        const hash = issueHash(data);
        const aiHash = r.ai_hash === r.hash ? hash : r.ai_hash;
        if (there) db.prepare('UPDATE issues SET ai = ?, ai_hash = ?, ai_error = NULL WHERE id = ?').run(r.ai, aiHash, id);
        else db.prepare('UPDATE issues SET id = ?, repo = ?, data = ?, hash = ?, ai_hash = ? WHERE id = ?').run(id, to, JSON.stringify(data), hash, aiHash, r.id);
      }
      // An issue can have one unfinished job. If both copies have one, the old copy's stays with it until it has finished.
      db.prepare('UPDATE OR IGNORE jobs SET issue_id = ? WHERE issue_id = ?').run(id, r.id);
      if (!there) continue;
      // Listed twice by an earlier version. The old copy stays, closed, and what the owner decided on it carries over.
      if (r.later) db.prepare("UPDATE issues SET later = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM jobs WHERE issue_id = ?1 AND state NOT IN ('done', 'cancelled'))").run(id);
      if (r.open || r.later) db.prepare('UPDATE issues SET open = 0, later = 0 WHERE id = ?').run(r.id);
    }
  }

  /** Another repository may have held this name before. Its issues move to the name it has now, so the two never mix. */
  async function freeName(repo, id) {
    const held = otherHolder(repo, id);
    if (!held) return;
    const now = await repoName(held.github_id);
    if (now === null) { db.prepare('DELETE FROM repos WHERE github_id = ?').run(held.github_id); return; } // gone, and replaced by this one
    transaction(() => {
      if (now.toLowerCase() === repo.toLowerCase() || otherHolder(now, held.github_id)) throw new Error(`Cannot tell which repository is ${repo}, because names were exchanged`);
      rename(held.name, now);
      db.prepare('UPDATE repos SET name = ? WHERE github_id = ?').run(now, held.github_id);
    });
  }

  /** Recognise a repository by GitHub's id, and bring what is stored under its earlier names to `repo`. */
  function identify(repo, { id, asked }) {
    if (otherHolder(repo, id)) throw new Error(`Another repository is stored as ${repo}`);
    const known = db.prepare('SELECT name FROM repos WHERE github_id = ?').get(id)?.name;
    const names = new Set(known && known !== repo ? [known] : []);
    // GitHub redirected the name asked for, or this is the first read since ids were kept: look for issues under that name too.
    if (!known || asked.toLowerCase() !== repo.toLowerCase()) {
      for (const r of db.prepare('SELECT DISTINCT repo FROM issues WHERE repo COLLATE NOCASE IN (?, ?)').all(asked, repo)) if (r.repo !== repo) names.add(r.repo);
    }
    for (const name of names) if (!otherHolder(name, id)) rename(name, repo);
    if (known !== repo) db.prepare('INSERT INTO repos VALUES (?, ?) ON CONFLICT(github_id) DO UPDATE SET name = excluded.name').run(id, repo);
  }

  /** Bring the stored issues in line with GitHub's open ones, writing only what differs. `from` is GitHub's id and the name asked for. */
  function store(repo, issues, from) {
    titles.delete(repo);
    const put = db.prepare(`INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET open = 1, data = excluded.data,
        ai_tries = CASE WHEN hash = excluded.hash THEN ai_tries ELSE 0 END, hash = excluded.hash
      WHERE issues.open != 1 OR issues.data != excluded.data OR issues.hash != excluded.hash`);
    transaction(() => {
      if (from) identify(repo, from);
      db.prepare(`UPDATE issues SET open = 0 WHERE ${IN_REPO} AND open != 0 AND number NOT IN (SELECT value FROM json_each(?2))`).run(repo, JSON.stringify(issues.map((i) => i.number)));
      for (const i of issues) put.run(`${repo}#${i.number}`, repo, i.number, JSON.stringify(i), issueHash(i));
    });
  }

  // A worker's own comments and pull request change its issue, but the decision they would inform has been made.
  // Sorting again waits until the job is withdrawn. Queued work still counts, because its difficulty picks the model.
  const unsorted = () => db.prepare(`SELECT * FROM issues WHERE open = 1 AND (ai_hash IS NULL OR ai_hash != hash) AND (ai_tries < ? OR ai_error = ?)
    AND (ai IS NULL OR NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.issue_id = issues.id AND jobs.state IN ('starting', 'running', 'waiting', 'needs_you')))`).all(MAX_TRIES, NO_QUOTA);

  async function sort() {
    if (sorting) return;
    sorting = true;
    try {
      // Share an account lookup across simultaneous starts. Later batches
      // recheck availability so a long pass can pause or change accounts.
      let checking;
      let paused = false;
      function pause(reason) {
        if (!paused) console.warn('Sorting paused until the next sync:', reason);
        paused = true;
      }
      for (let rows = unsorted(); rows.length; rows = unsorted()) {
        status.sorting = rows.length; onChange();
        const batches = [];
        for (const [repo, list] of Map.groupBy(rows, (r) => r.repo)) for (let i = 0; i < list.length; i += BATCH) batches.push([repo, list.slice(i, i + BATCH)]);
        await pool(batches, PARALLEL, async ([repo, list]) => {
          if (paused) return;
          let env;
          try {
            checking ??= Promise.resolve().then(classifierEnv).finally(() => { checking = null; });
            env = await checking;
          } catch (e) {
            return pause(e?.message === NO_QUOTA ? NO_QUOTA : 'classifier setup failed');
          }
          let answers = new Map();
          let error = 'The classifier skipped this issue';
          try {
            answers = await classify(repo, list.map((r) => JSON.parse(r.data)), openTitles(repo), env);
          } catch (e) {
            if (e?.message === NO_QUOTA) return pause(NO_QUOTA);
            error = String(e?.message ?? e).slice(0, 300);
            console.warn(`sorting ${repo}:`, error);
          }
          for (const r of list) {
            const ai = answers.get(r.number);
            if (ai) db.prepare('UPDATE issues SET ai = ?, ai_hash = ?, ai_error = NULL, ai_tries = 0 WHERE id = ?').run(JSON.stringify(ai), r.hash, r.id);
            else {
              // Old versions charged attempts even though no account was available.
              const tries = r.ai_error === NO_QUOTA ? 0 : r.ai_tries;
              db.prepare('UPDATE issues SET ai_error = ?, ai_tries = ? WHERE id = ?').run(error, tries + 1, r.id);
            }
          }
          status.sorting = Math.max(0, status.sorting - list.length); onChange();
        });
        if (paused) return;
      }
    } finally { sorting = false; titles.clear(); status.sorting = 0; onChange(); }
  }

  return { status, sync, sort, store };
}
