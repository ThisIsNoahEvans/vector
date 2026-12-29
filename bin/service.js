#!/usr/bin/env node
/** Optional Linux user service. Never needs root, and never writes credentials into the unit. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultConfigDir, readConfig } from '../monitor/src/transport/companion.js';

const root = resolve(import.meta.dirname, '..');
const [mode, option] = process.argv.slice(2);
const usage = 'Use npm run service -- hub or npm run service -- collector. Add --print to preview.';
const quote = (s) => JSON.stringify(s.replaceAll('%', '%%'));
function install() {
  if (!['hub', 'collector'].includes(mode) || (option && option !== '--print')) throw new Error(usage);
  if (/[\r\n]/.test(root)) throw new Error('Move Vector to a path without line breaks.');
  const name = 'vector-' + mode + '.service';
  const command = mode === 'hub' ? '--env-file-if-exists=.env server.js' : 'bin/collector.js';
  const unit = `# Managed by Vector
[Unit]
Description=Vector ${mode}
After=network-online.target

[Service]
WorkingDirectory=${root.replaceAll('%', '%%')}
ExecStart=${quote(process.execPath.replaceAll('$', '$$$$'))} ${command}
Environment=${quote('PATH=' + process.env.PATH)}
Restart=on-failure
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
`;
  if (option === '--print') return process.stdout.write(unit);
  if (process.platform !== 'linux') throw new Error('User services require Linux with systemd. See README for macOS and Windows.');
  if (mode === 'collector' && !readConfig(defaultConfigDir())?.token) throw new Error('Pair first with npm run collector.');
  const folder = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user');
  const path = join(folder, name);
  const systemctl = (...args) => execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit' });
  mkdirSync(folder, { recursive: true });
  try {
    const old = readFileSync(path, 'utf8');
    if (old !== unit) throw new Error('A different unit exists at ' + path + '. Back it up before replacing it.');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    writeFileSync(path, unit, { mode: 0o600, flag: 'wx' });
  }
  systemctl('daemon-reload');
  systemctl('enable', '--now', name);
  systemctl('is-active', name);
  console.log('Installed ' + name + '. Check logs with journalctl --user -u ' + name);
}
try { install(); } catch (e) { console.error(e.message); process.exitCode = 1; }
