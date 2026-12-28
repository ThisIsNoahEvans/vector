import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from './run.js';

// Asking git for every checkout's remote was most of a refresh. The answer is remembered with a stamp of each file git
// could have read it from, and git is asked again if any differ. A wrong answer would send work to the wrong repo, so
// anything not fully understood here is never remembered.
const known = new Map(); // checkout -> { url, files, stamp }
let shared; // git's system and per-user config paths, which exist or not
const SETTLED = 2000; // a file changed this recently could change again without its times moving

const text = (path) => { try { return readFileSync(path, 'utf8').trim(); } catch { return null; } };

async function sharedConfig() {
  const paths = await Promise.all(['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL'].map((name) => run('git', ['var', name], { readOnly: true })));
  return paths.join('\n').split('\n').filter(Boolean);
}

/** Every file that decides a checkout's remote, or null when git would look outside this folder. */
async function sources(root) {
  const dotGit = join(root, '.git');
  const entry = statSync(dotGit, { throwIfNoEntry: false });
  if (!entry) return null;
  // In a worktree or submodule .git is a file naming the real folder, and worktrees share the main checkout's config.
  const pointer = entry.isDirectory() ? null : text(dotGit)?.match(/^gitdir: (.+)$/)?.[1];
  if (!entry.isDirectory() && !pointer) return null;
  const gitDir = pointer ? resolve(root, pointer) : dotGit;
  const common = resolve(gitDir, text(join(gitDir, 'commondir')) ?? '.');
  shared ??= await sharedConfig();
  return { config: join(common, 'config'), files: [root, dotGit, gitDir, join(gitDir, 'HEAD'), join(gitDir, 'commondir'), join(gitDir, 'config.worktree'),
    common, join(common, 'config'), join(common, 'remotes/origin'), join(common, 'branches/origin'), ...shared] };
}

/** Changes when any of the files is edited, replaced, added or removed. Folders count only as themselves, as git writes in them constantly. */
function stampOf(files) {
  let newest = 0;
  const stamp = files.map((path) => {
    const s = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!s) return 'none';
    const self = [s.dev, s.ino, s.uid, s.mode];
    if (s.isDirectory()) return self.join();
    newest = Math.max(newest, Number(s.ctimeMs), Number(s.mtimeMs));
    return [...self, s.size, s.mtimeNs, s.ctimeNs].join();
  }).join('\n');
  return { stamp, newest };
}

/** Whether git reads this checkout's config from the watched files alone. Includes can depend on anything, so they rule it out. */
async function onlyFrom(root, { config, files }) {
  const parts = (await run('git', ['-C', root, 'config', '--list', '--show-origin', '-z'], { readOnly: true })).split('\0');
  const watched = new Set(files.filter((f) => statSync(f, { throwIfNoEntry: false })).map((f) => realpathSync(f)));
  const read = new Set();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i].startsWith('file:') || /^include(if)?\./i.test(parts[i + 1])) return false;
    read.add(realpathSync(resolve(root, parts[i].slice(5))));
  }
  return read.has(realpathSync(config)) && [...read].every((f) => watched.has(f));
}

/** The URL git uses for this checkout's origin. Rejects, and remembers nothing, if there is none. */
export async function originUrl(root) {
  const last = known.get(root);
  try { if (last && stampOf(last.files).stamp === last.stamp) return last.url; } catch { /* ask git */ }
  known.delete(root);
  const started = Date.now();
  let from = null;
  let before;
  try { from = await sources(root); if (from) before = stampOf(from.files); } catch { from = null; }
  const url = (await run('git', ['-C', root, 'remote', 'get-url', 'origin'], { readOnly: true })).trim();
  try {
    if (from && before.newest < started - SETTLED && await onlyFrom(root, from) && stampOf(from.files).stamp === before.stamp) known.set(root, { url, files: from.files, stamp: before.stamp });
  } catch { /* not remembered */ }
  return url;
}
