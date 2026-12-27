import { openIssues, issueHash } from './github.js';
import { classify as classifyIssues } from './classify.js';

const BATCH = 9;
const PARALLEL = 6;
const MAX_TRIES = 3;
// The repo given first. Every id is repo#number, so the primary key finds its issues without reading the whole table ('$' follows '#').
const IN_REPO = "id > ?1 || '#' AND id < ?1 || '$' AND repo = ?1";

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => { while (queue.length) await fn(queue.shift()); }));
}

export function createSync({ db, machines, onChange, classify = classifyIssues }) {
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
          const { repo, issues } = await openIssues(p);
          // GitHub answers with the current name when a machine still has the old one.
          if (repo.toLowerCase() !== key) for (const m of machines.all()) if (m.projects.has(key) && !m.projects.has(repo.toLowerCase())) m.projects.set(repo.toLowerCase(), m.projects.get(key));
          store(repo, issues);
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

  /** Bring the stored issues in line with GitHub's open ones, writing only what differs. */
  function store(repo, issues) {
    titles.delete(repo);
    const put = db.prepare(`INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET open = 1, data = excluded.data,
        ai_tries = CASE WHEN hash = excluded.hash THEN ai_tries ELSE 0 END, hash = excluded.hash
      WHERE issues.open != 1 OR issues.data != excluded.data OR issues.hash != excluded.hash`);
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE issues SET open = 0 WHERE ${IN_REPO} AND open != 0 AND number NOT IN (SELECT value FROM json_each(?2))`).run(repo, JSON.stringify(issues.map((i) => i.number)));
      for (const i of issues) put.run(`${repo}#${i.number}`, repo, i.number, JSON.stringify(i), issueHash(i));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  const unsorted = () => db.prepare('SELECT * FROM issues WHERE open = 1 AND (ai_hash IS NULL OR ai_hash != hash) AND ai_tries < ?').all(MAX_TRIES);

  async function sort() {
    if (sorting) return;
    sorting = true;
    try {
      for (let rows = unsorted(); rows.length; rows = unsorted()) {
        status.sorting = rows.length; onChange();
        const batches = [];
        for (const [repo, list] of Map.groupBy(rows, (r) => r.repo)) for (let i = 0; i < list.length; i += BATCH) batches.push([repo, list.slice(i, i + BATCH)]);
        await pool(batches, PARALLEL, async ([repo, list]) => {
          let answers = new Map();
          let error = 'The classifier skipped this issue';
          try { answers = await classify(repo, list.map((r) => JSON.parse(r.data)), openTitles(repo)); } catch (e) { error = e.message.slice(0, 300); console.warn(`sorting ${repo}:`, error); }
          for (const r of list) {
            const ai = answers.get(r.number);
            if (ai) db.prepare('UPDATE issues SET ai = ?, ai_hash = ?, ai_error = NULL, ai_tries = 0 WHERE id = ?').run(JSON.stringify(ai), r.hash, r.id);
            else db.prepare('UPDATE issues SET ai_error = ?, ai_tries = ai_tries + 1 WHERE id = ?').run(error, r.id);
          }
          status.sorting = Math.max(0, status.sorting - list.length); onChange();
        });
      }
    } finally { sorting = false; titles.clear(); status.sorting = 0; onChange(); }
  }

  return { status, sync, sort, store };
}
