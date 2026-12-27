import { spawn } from 'node:child_process';

const KILL_AFTER = 2000;

/**
 * Run a command without a shell. Resolves stdout, rejects with stderr.
 *
 * At its timeout a command is asked to stop but still waited for, because a caller told too early could repeat work
 * that is still going on. Set readOnly only for a command that certainly changes nothing. That one is abandoned at
 * once: it and everything it started are stopped, even if something ignores the request or holds the output open.
 */
export function run(cmd, args, { input, timeout = 60_000, env, cwd, readOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    // Its own process group, so that the timeout of a read can reach its descendants too.
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, cwd, detached: readOnly, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const settle = (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      const why = timedOut ? `timed out after ${timeout / 1000}s` : (err || out).trim().slice(-600) || `exit ${code}`;
      const e = new Error(`${cmd}: ${why}`);
      e.timedOut = timedOut;
      e.stdout = out;
      reject(e);
    };
    const signal = (name) => { try { process.kill(-child.pid, name); } catch { /* already gone */ } };
    const timer = setTimeout(() => {
      timedOut = true;
      if (!readOnly) return child.kill('SIGTERM');
      // A command that has already finished keeps its result. Only something it left behind holds the output open.
      if (child.exitCode === null && child.signalCode === null) {
        signal('SIGTERM');
        setTimeout(signal, KILL_AFTER, 'SIGKILL');
      }
      settle(child.exitCode);
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeout);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', settle);
    child.stdin.end(input ?? '');
  });
}
