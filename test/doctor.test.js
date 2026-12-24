import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('doctor reports missing setup without exposing subprocess output or starting T3 workers', t => {
  const home = mkdtempSync(join(tmpdir(), 'doctor-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const cmd of ['git', 't3', 'claude', 'python3', 'gh']) {
    writeFileSync(join(home, cmd), '#!/bin/sh\necho private-output >&2\necho "$@" >> "$HOME/calls"\nexit 1\n', { mode: 0o700 });
  }
  const result = spawnSync(process.execPath, ['bin/doctor.js'], {
    env: { HOME: home, PATH: home, ROUTING_SKILL: join(home, 'missing') }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAIL.*gh auth status/);
  assert.match(result.stdout, /FAIL.*No project/);
  assert.match(result.stdout, /FAIL.*model-routing-guide/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-output/);
  assert.deepEqual(readFileSync(join(home, 'calls'), 'utf8').trim().split('\n'),
    ['--version', '--version', '--version', '--version', 'auth status']);
});
