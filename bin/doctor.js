// Never include command output, exception text, account names or credentials.
import { run } from '../lib/run.js';
import { accounts } from '../lib/usage.js';
import { localEnvironmentId } from '../lib/machines.js';
import { scratchProject, localProjects } from '../lib/github.js';

async function check(label, probe) {
  try {
    if (await probe()) {
      console.log('OK  ', label);
      return;
    }
  } catch (error) {
    if (error.message === 'No Claude account has quota left') label = 'Claude sorting has no available quota. Check T3 limits and retry after reset.';
  }
  console.log('FAIL', label);
  process.exitCode = 1;
}

await check('Use Node 24 or later', () => Number(process.versions.node.split('.')[0]) >= 24);
for (const command of ['git', 'python3', 't3', 'claude', 'gh']) {
  const args = command === 'gh' ? ['auth', 'status'] : ['--version'];
  await check([command, ...args].join(' '), async () => {
    await run(command, args, { timeout: 15000 });
    return true;
  });
}
await check('Start T3 with a local environment', localEnvironmentId);
await check('Open No project in T3', scratchProject);
await check('Add a local GitHub checkout with an origin remote to T3', async () => (await localProjects()).size);
let providers = [];
await check('Enable providers and refresh model lists in T3', async () => {
  providers = await accounts();
  return providers.length;
});
await check('Load model-routing-guide and rank a local worker', async () => {
  const { route } = await import('../lib/routing.js');
  return (await route(providers, 5)).ranked.length;
});
await check('Provide a Claude account with quota and settings.json for sorting', async () => {
  const { claudeEnv } = await import('../lib/classify.js');
  return claudeEnv(providers);
});
await check('Provide an Antigravity Neon supervisor below 90% usage', async () => {
  const { pickAccount } = await import('../lib/orchestrator.js');
  return pickAccount(providers);
});
