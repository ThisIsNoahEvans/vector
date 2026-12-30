import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { HASH_VERSION, issueHash } from './github.js';

// An issue without its text, which is most of its size and is never listed. Queries must repeat this exactly to be served by the issue_list index.
const FIELDS = "json_remove(data, '$.body', '$.comments')";

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS issues (
      id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
      open INTEGER NOT NULL DEFAULT 1, later INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL, hash TEXT NOT NULL,
      ai TEXT, ai_hash TEXT, ai_error TEXT, ai_tries INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, issue_id TEXT NOT NULL,
      state TEXT NOT NULL, pick TEXT, auto INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
      thread_id TEXT, link TEXT, nudges INTEGER NOT NULL DEFAULT 0, detail TEXT,
      created_at INTEGER NOT NULL, started_at INTEGER, idle_since INTEGER, ended_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_live_job ON jobs(issue_id)
      WHERE state NOT IN ('done', 'cancelled');
    CREATE TABLE IF NOT EXISTS deployment_locks (repo TEXT PRIMARY KEY, thread TEXT NOT NULL, turn TEXT NOT NULL, members TEXT NOT NULL, delivery TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, thread_id TEXT, note TEXT, notified INTEGER,
      starts INTEGER NOT NULL DEFAULT 0, tried TEXT NOT NULL, last_tick INTEGER NOT NULL DEFAULT 0, last_added INTEGER,
      report TEXT, report_at INTEGER, report_sent INTEGER, created_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS answers (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, via TEXT NOT NULL, question TEXT, message TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- GitHub's own id for each repository, which a rename does not change, and the name its issues are stored under.
    CREATE TABLE IF NOT EXISTS repos (github_id TEXT PRIMARY KEY, name TEXT NOT NULL);
  `);
  const has = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
  for (const c of ['unreachable_since', 'run_id', 'notified']) if (!has.has(c)) db.exec(`ALTER TABLE jobs ADD COLUMN ${c} INTEGER`);
  db.exec('CREATE INDEX IF NOT EXISTS jobs_run ON jobs(run_id)');
  if (!has.has('withdrawal_pending')) db.exec('ALTER TABLE jobs ADD COLUMN withdrawal_pending INTEGER');
  if (!has.has('requested')) db.exec('ALTER TABLE jobs ADD COLUMN requested TEXT');
  if (!has.has('worker_status')) db.exec('ALTER TABLE jobs ADD COLUMN worker_status TEXT');
  if (!has.has('worker_snapshot')) db.exec('ALTER TABLE jobs ADD COLUMN worker_snapshot TEXT');
  if (!has.has('worker_run')) db.exec('ALTER TABLE jobs ADD COLUMN worker_run TEXT');
  if (!has.has('worker_changed')) db.exec('ALTER TABLE jobs ADD COLUMN worker_changed INTEGER');
  // Where Triage suggested the worker should run, and why it went elsewhere.
  if (!has.has('suggested')) db.exec('ALTER TABLE jobs ADD COLUMN suggested TEXT');
  if (!has.has('override_reason')) db.exec('ALTER TABLE jobs ADD COLUMN override_reason TEXT');
  // A supervisor already in flight may have read a list of jobs to launch.
  // Leave that run with it until it hands over explicitly.
  if (!db.prepare('PRAGMA table_info(runs)').all().some(c => c.name === 'dispatch'))
    db.exec('ALTER TABLE runs ADD COLUMN dispatch INTEGER NOT NULL DEFAULT 0');
  // Holds everything the page lists, so listing never reads the bodies and comments. SQLite keeps it correct on every write.
  // It starts with id, not open, so it never changes the order that other queries for open issues get their rows in.
  db.exec(`CREATE INDEX IF NOT EXISTS issue_list ON issues(id, open, repo, later, ai, ai_error, ${FIELDS})`);
  // Issues sorted before the hash covered this much keep their answers. Otherwise an upgrade would sort every one again at once.
  const rehash = db.prepare('UPDATE issues SET hash = ?1, ai_hash = ?1 WHERE id = ?2');
  db.exec('BEGIN');
  for (const r of db.prepare('SELECT id, data FROM issues WHERE ai_hash = hash AND substr(hash, 1, ?) != ?').all(HASH_VERSION.length, HASH_VERSION)) rehash.run(issueHash(JSON.parse(r.data)), r.id);
  db.exec('COMMIT');
  return db;
}

/** What the page lists: open issues, and the given jobs with the title and address of their issue, open or closed. */
export function listWork(db, jobs) {
  const byId = new Map();
  const issues = [];
  for (const r of db.prepare(`SELECT id, open, repo, later, ai, ai_error, ${FIELDS} AS fields FROM issues INDEXED BY issue_list
    WHERE open = 1 OR id IN (SELECT issue_id FROM jobs) ORDER BY rowid`).all()) {
    const d = JSON.parse(r.fields);
    byId.set(r.id, d);
    if (r.open) issues.push({ id: r.id, repo: r.repo, later: Boolean(r.later), ...d, ai: r.ai && JSON.parse(r.ai), aiError: r.ai_error });
  }
  return { issues, jobs: jobs.map((j) => { const { title, url } = byId.get(j.issue_id); return { ...j, title, url }; }) };
}

const DEFAULTS = { maxRunning: 4, maxPerRepo: 1, paused: false, manager: 'orchestrator', machineLimits: {}, accountPriority: [] };
const MAX_AGENTS = 50;

export function getSettings(db) {
  const out = { ...DEFAULTS };
  for (const { key, value } of db.prepare('SELECT * FROM settings').all()) if (key in out) out[key] = JSON.parse(value);
  out.accountPriority = out.accountPriority.filter((p) => !p.until || Date.parse(p.until) > Date.now());
  return out;
}

/** Change some settings, or none of them if any value is not valid. */
export function setSettings(db, patch) {
  const next = new Map();
  for (const k of ['maxRunning', 'maxPerRepo']) {
    if (patch[k] === undefined) continue;
    if (!Number.isInteger(patch[k]) || patch[k] < 1 || patch[k] > MAX_AGENTS) throw new Error(`${k} must be 1 to ${MAX_AGENTS}`);
    next.set(k, patch[k]);
  }
  if (patch.machineLimits !== undefined) {
    const limits = Object.entries(patch.machineLimits ?? {}).filter(([, n]) => n !== null); // null means automatic
    if (limits.some(([id, n]) => !/^[\w-]{1,64}$/.test(id) || !Number.isInteger(n) || n < 1 || n > MAX_AGENTS)) throw new Error(`A machine limit must be 1 to ${MAX_AGENTS}, or empty for automatic`);
    next.set('machineLimits', Object.fromEntries(limits));
  }
  if (patch.accountPriority !== undefined) {
    // Named by driver and label, because the same account has a different id on each machine. until: null lasts until changed.
    const list = patch.accountPriority;
    const text = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
    if (!Array.isArray(list) || list.length > 50 || list.some((p) => !text(p?.driver) || !text(p.label) || (p.until != null && (!text(p.until) || Number.isNaN(Date.parse(p.until)))))) throw new Error('That account order is not valid');
    if (new Set(list.map((p) => `${p.driver}|${p.label}`)).size !== list.length) throw new Error('An account can only be in the order once');
    next.set('accountPriority', list.map((p) => ({ driver: p.driver, label: p.label, until: p.until ?? null })));
  }
  if (patch.manager !== undefined) {
    if (!['orchestrator', 'single'].includes(patch.manager)) throw new Error('Unknown manager');
    next.set('manager', patch.manager);
  }
  if (patch.paused !== undefined) next.set('paused', Boolean(patch.paused));
  const put = db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.exec('BEGIN');
  try { for (const [key, value] of next) put.run(key, JSON.stringify(value)); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}
