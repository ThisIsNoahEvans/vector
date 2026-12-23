import { spawn } from 'node:child_process';

/** Run a command without a shell. Resolves stdout, rejects with stderr. */
export function run(cmd, args, { input, timeout = 60_000, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeout);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      const why = timedOut ? `timed out after ${timeout / 1000}s` : (err || out).trim().slice(-600) || `exit ${code}`;
      const e = new Error(`${cmd}: ${why}`);
      e.timedOut = timedOut;
      e.stdout = out;
      reject(e);
    });
    child.stdin.end(input ?? '');
  });
}
