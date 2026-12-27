import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'triage-refresh-'));
after(() => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, 'userdata'));
writeFileSync(join(home, 'userdata/settings.json'), '{}');
const t3 = new DatabaseSync(join(home, 'userdata/statev2.sqlite'));
t3.exec('CREATE TABLE projection_projects (project_id, title, workspace_root, deleted_at)'); t3.close();
process.env.T3CODE_HOME = home; // read when the module loads
const { createMachines } = await import('../lib/machines.js');

test('a machine that is not answering holds up only the first refresh, and gets no work until it replies', async () => {
  const links = ['good', 'bad'].map((id) => ({ environmentId: id, label: id, status: 'reachable', access: 'full-access' }));
  let answer = async () => { throw new Error('timeout'); };
  let asked = 0;
  const replies = { t3_environment_links: { links }, t3_environment_read: { label: 'x', platform: { os: 'linux' }, machine: {} }, t3_thread_list: { threads: [] }, orchestrator_capabilities: { providers: [] }, t3_project_list: { projects: [] } };
  const machines = createMachines({ localId: 'pc', onChange() {}, mcp: { connected: () => true, async call(name, args) {
    if (args.environmentId === 'bad') { if (name === 't3_environment_read') asked++; await answer(); }
    return replies[name];
  } } });
  const bad = () => machines.get('bad').reachable;
  await machines.refresh({ full: true });
  assert.equal(machines.get('good').reachable, true); assert.equal(bad(), false);

  let reply;
  const waiting = new Promise((resolve) => { reply = resolve; });
  answer = () => waiting;
  const patient = machines.refresh({ full: true }); // the owner's Recalculate waits as before
  let finished = false;
  void patient.then(() => { finished = true; });
  const at = performance.now();
  // Shares the refresh under way, without waiting for the missing reply.
  await machines.refresh();
  assert.ok(performance.now() - at < 5000);
  assert.equal(bad(), false); assert.equal(finished, false); assert.equal(asked, 2);
  reply();
  await patient;
  assert.equal(bad(), true); assert.equal(asked, 2);
  await machines.refresh({ full: true });
  assert.equal(asked, 3);
});
