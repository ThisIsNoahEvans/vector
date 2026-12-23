import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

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
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const has = db.prepare('PRAGMA table_info(jobs)').all().some((c) => c.name === 'unreachable_since');
  if (!has) db.exec('ALTER TABLE jobs ADD COLUMN unreachable_since INTEGER');
  return db;
}

const DEFAULTS = { maxRunning: 4, maxPerRepo: 1, paused: false };

export function getSettings(db) {
  const out = { ...DEFAULTS };
  for (const { key, value } of db.prepare('SELECT * FROM settings').all()) if (key in out) out[key] = JSON.parse(value);
  return out;
}

export function setSettings(db, patch) {
  const put = db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const k of ['maxRunning', 'maxPerRepo']) {
    if (patch[k] === undefined) continue;
    if (!Number.isInteger(patch[k]) || patch[k] < 1 || patch[k] > 20) throw new Error(`${k} must be 1 to 20`);
    put.run(k, JSON.stringify(patch[k]));
  }
  if (patch.paused !== undefined) put.run('paused', JSON.stringify(Boolean(patch.paused)));
}
