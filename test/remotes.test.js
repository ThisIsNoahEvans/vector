import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A git that writes down each call, a home of its own, and no config from the machine running the tests.
const dir = mkdtempSync(join(tmpdir(), 'triage-remotes-'));
const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const calls = join(dir, 'calls');
mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'home')); mkdirSync(join(dir, 't3/userdata'), { recursive: true });
writeFileSync(join(dir, 'bin/git'), `#!/bin/sh\necho "$*" >>'${calls}'\nexec '${real}' "$@"\n`);
chmodSync(join(dir, 'bin/git'), 0o755);
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
Object.assign(process.env, { PATH: join(dir, 'bin') + delimiter + process.env.PATH, HOME: join(dir, 'home'), GIT_CONFIG_SYSTEM: join(dir, 'system'), T3CODE_HOME: join(dir, 't3') });
delete process.env.XDG_CONFIG_HOME; delete process.env.T3_DB;
test.after(() => rmSync(dir, { recursive: true }));

const { originUrl } = await import('../lib/remotes.js');
const { localProjects } = await import('../lib/github.js');

const git = (...args) => execFileSync(real, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const url = (name) => `https://github.com/example/${name}.git`;
let n = 0;
function checkout(name = 'one') {
  const root = join(dir, `r${++n}`);
  git('init', '-q', root);
  git('-C', root, 'remote', 'add', 'origin', url(name));
  return root;
}
// Files changed in the last two seconds are not trusted yet. Move the clock on rather than wait, past the file system's own tick.
let ahead = 0;
const now = Date.now;
Date.now = () => now() + ahead;
const settle = async () => { await new Promise((r) => setTimeout(r, 25)); ahead += 3000; };
const asked = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((l) => l.includes('get-url')).length : 0);
async function look(root) { const before = asked(); const got = await originUrl(root).catch(() => null); return [got, asked() - before]; }
/** What git says now must be what is returned, however it was found. */
async function right(root) {
  let want = null;
  try { want = git('-C', root, 'remote', 'get-url', 'origin'); } catch { /* none */ }
  const [got] = await look(root);
  assert.equal(got, want);
  return got;
}
async function remembered(root) { await look(root); assert.equal((await look(root))[1], 0, 'remembered'); }

test('git is asked once, and again after every way the remote can change', async () => {
  ahead = 0;
  const root = checkout();
  assert.deepEqual(await look(root), [url('one'), 1]);
  assert.deepEqual(await look(root), [url('one'), 1], 'a config written a moment ago is not trusted');
  await settle();
  await remembered(root);

  // Same length and same modification time, straight away.
  const config = join(root, '.git/config');
  const { atime, mtime } = statSync(config);
  git('-C', root, 'remote', 'set-url', 'origin', url('two')); utimesSync(config, atime, mtime);
  assert.equal(await right(root), url('two'));
  await settle(); await remembered(root);
  writeFileSync(config, readFileSync(config, 'utf8').replace('two', 'six')); utimesSync(config, atime, mtime);
  assert.equal(await right(root), url('six'));

  await settle(); await remembered(root);
  git('-C', root, 'remote', 'remove', 'origin');
  assert.equal(await right(root), null);
  assert.deepEqual(await look(root), [null, 1], 'a failure is never remembered');
  git('-C', root, 'remote', 'add', 'origin', url('new'));
  assert.equal(await right(root), url('new'));
});

test('a rewrite rule added to or removed from the user or system config is noticed', async () => {
  const root = checkout();
  const files = [join(dir, 'home/.gitconfig'), join(dir, 'home/.config/git/config'), join(dir, 'system')];
  mkdirSync(join(dir, 'home/.config/git'), { recursive: true });
  await settle();
  for (const file of files) {
    await remembered(root);
    git('config', '--file', file, 'url.https://github.com/moved/.insteadOf', 'https://github.com/example/');
    assert.equal(await right(root), 'https://github.com/moved/one.git');
    await settle();
    await remembered(root); // rules themselves are fine to remember
    rmSync(file);
    assert.equal(await right(root), url('one'));
  }
});

test('a config that includes another is always asked, even while the other file is missing', async () => {
  const root = checkout();
  const other = join(dir, 'other');
  git('-C', root, 'config', 'include.path', other);
  await settle();
  await look(root);
  assert.deepEqual(await look(root), [url('one'), 1]);
  git('config', '--file', other, 'url.https://github.com/moved/.insteadOf', 'https://github.com/example/');
  assert.equal(await right(root), 'https://github.com/moved/one.git');
  git('-C', root, 'config', '--unset', 'include.path');
  git('-C', root, 'config', 'includeIf.onbranch:main.path', other);
  await settle();
  await look(root);
  assert.equal((await look(root))[1], 1);
});

test('worktrees follow the main checkout, their own config and a new target', async () => {
  const main = checkout();
  git('-C', main, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x');
  const tree = join(dir, 'tree');
  git('-C', main, 'worktree', 'add', '-q', tree);
  await settle(); await remembered(tree);
  git('-C', main, 'remote', 'set-url', 'origin', url('two'));
  assert.equal(await right(tree), url('two'));

  git('-C', main, 'config', 'extensions.worktreeConfig', 'true');
  await settle(); await remembered(tree);
  git('-C', tree, 'config', '--worktree', 'url.https://github.com/moved/.insteadOf', 'https://github.com/example/');
  assert.equal(await right(tree), 'https://github.com/moved/two.git');
  assert.equal(await right(main), url('two'));

  await settle(); await remembered(tree);
  const three = checkout('three');
  writeFileSync(join(tree, '.git'), `gitdir: ${join(three, '.git')}\n`);
  assert.equal(await right(tree), url('three'));
  await settle(); await remembered(tree);
  renameSync(three, `${three}-moved`);
  assert.equal(await right(tree), null);
});

test('a checkout that is deleted, swapped or only part of another repo is right', async () => {
  const root = checkout();
  const other = checkout('two');
  await settle(); await remembered(root);
  renameSync(root, `${root}-old`);
  assert.equal(await right(root), null);
  renameSync(other, root); // an old folder moved in: nothing inside it looks new
  assert.equal(await right(root), url('two'));

  const part = join(root, 'part');
  mkdirSync(part);
  await settle();
  assert.equal(await right(part), url('two'));
  assert.equal((await look(part))[1], 1, 'not remembered');
  git('init', '-q', part); git('-C', part, 'remote', 'add', 'origin', url('part'));
  assert.equal(await right(part), url('part'));
});

test('projects keep their order and prefer a real checkout, remembered or not', async () => {
  const db = new DatabaseSync(join(dir, 't3/userdata/statev2.sqlite'));
  db.exec('CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT)');
  const scratch = join(dir, 't3/scratch/copy');
  git('init', '-q', scratch); git('-C', scratch, 'remote', 'add', 'origin', url('one'));
  const roots = [checkout('one'), scratch, checkout('two'), join(dir, 'gone'), checkout('three')];
  roots.forEach((root, i) => db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run(`p${i}`, `P${i}`, root));
  db.close();
  await settle();
  const first = [...await localProjects()];
  assert.deepEqual(first.map(([k, p]) => [k, p.projectId]), [['example/one', 'p0'], ['example/two', 'p2'], ['example/three', 'p4']]);
  const before = asked();
  assert.deepEqual([...await localProjects()], first);
  assert.equal(asked() - before, 1, 'only the missing checkout');
});
