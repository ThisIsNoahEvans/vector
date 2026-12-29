// Only committed files enter a release. This does not publish anything.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const names = git('ls-tree', '-rz', '--name-only', 'HEAD').split('\0').filter(Boolean);
const sensitive = /(^|\/)(data|node_modules|\.env(?!\.example$)|.*\.(sqlite.*|key|pem|log)|access-key|grok-key|t3-access\.json|companion\.json|auth\.json|vapid\.json)(\/|$)/i;
const unsafe = names.filter((name) => sensitive.test(name));
const patterns = [
  /-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[\w-]{30,}|github_pat_[\w-]{30,}|apmc?_[\w-]{36,}|sk-(?:proj-)?[\w-]{35,})/,
  /^\s*(?:GROK_WEBHOOK|VECTOR_MCP_KEY|APM_MCP_KEY)\s*=\s*[^\s#]+/m,
];
for (const name of names.filter((n) => !/\.(png|woff2)$/.test(n))) {
  const content = git('show', 'HEAD:' + name);
  if (patterns.some((pattern) => pattern.test(content))) unsafe.push(name);
}
if (unsafe.length) throw new Error('Review possible private material in ' + [...new Set(unsafe)].join(', '));
if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('Commit tracked changes before building a release.');
const out = resolve(root, 'dist');
mkdirSync(out, { recursive: true });
const collector = resolve(out, 'vector-collector.zip');
git('archive', '--format=zip', '--prefix=vector-collector/', '--add-file=docs/collector/README.md',
  '--output=' + collector, 'HEAD', 'package.json', 'bin/collector.js', 'bin/service.js', 'monitor/package.json',
  'monitor/src/collectors', 'monitor/src/actions', 'monitor/src/transport', 'monitor/src/fleet',
  'monitor/src/env.js', 'monitor/src/notify', 'monitor/src/forecast', 'monitor/src/history', 'monitor/LICENSE');
console.log(collector);

// Include the matching client in the hub so owners can hand it out during pairing.
const hub = resolve(out, 'vector.zip');
git('archive', '--format=zip', '--prefix=vector/dist/', '--add-file=dist/vector-collector.zip',
  '--prefix=vector/', '--output=' + hub, 'HEAD');
console.log(hub);
