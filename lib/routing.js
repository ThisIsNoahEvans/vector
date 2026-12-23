import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './run.js';

const SKILL = process.env.ROUTING_SKILL || join(homedir(), '.claude2/skills/model-routing-guide');

const never = JSON.parse(readFileSync(join(SKILL, 'models.json'), 'utf8')).never.map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
/** Models the guide forbids outright, such as Carbon. */
export const banned = (model) => never.some((r) => r.test(model));

/** The guide's hard rule: each model family only through its own provider, and nothing it forbids. */
export function allowed(driver, model) {
  if (banned(model)) return false;
  if (driver === 'claudeAgent') return model.startsWith('claude-');
  if (driver === 'antigravity') return model.startsWith('gemini-');
  if (driver === 'codex') return model.startsWith('gpt-');
  return false;
}

/** Best models for a job on one machine's accounts. The guide's score.py decides; assigned counts work each account already has, by label. */
export async function route(accs, c, stakes = 0, assigned = {}) {
  if (!Number.isInteger(c) || c < 1 || c > 10) throw new Error('Complexity must be 1 to 10');
  const input = JSON.stringify({ complexity: c, stakes, accounts: accs.map((a) => ({
    ...a, assigned: assigned[a.label] ?? 0, models: a.models.filter((m) => m.effort && allowed(a.driver, m.id)).map((m) => ({ id: m.id, efforts: m.effort.values })),
  })) });
  const score = async (...flags) => JSON.parse(await run('python3', [join(SKILL, 'score.py'), ...flags], { input }));
  let result = await score();
  let weaker = false;
  if (!result.ranked.length) { result = await score('--allow-weaker'); weaker = true; }
  return { complexity: c, tier: result.requiredTier, weaker, ranked: result.ranked.slice(0, 6), advice: result.advice };
}

/**
 * Choose a machine, then a model on it. A machine is passed over when it could only offer weaker models
 * and another could do better. A fixed env is respected.
 */
export async function choose(ranking, accountsOf, { c, stakes, env, assigned }) {
  const open = ranking.filter((m) => m.ok && (!env || m.id === env));
  if (!open.length) throw new Error(env ? `That machine cannot take it: ${ranking.find((m) => m.id === env)?.reasons[0] ?? 'not linked'}` : 'No machine that has this project is available');
  let fallback = null;
  for (const m of open) {
    const r = await route(accountsOf(m.id), c, stakes, assigned);
    if (r.ranked.length && !r.weaker) return { env: m.id, ...r };
    if (!fallback || (!fallback.ranked.length && r.ranked.length)) fallback = { env: m.id, ...r };
  }
  return fallback;
}

/** Everything that may be picked by hand. Grok only appears here, never as a suggestion; OpenCode never does. */
export function pickable(accs) {
  return accs.map((a) => ({
    id: a.id, label: a.label, sessionUsedPct: a.sessionUsedPct ?? null, weeklyUsedPct: a.weeklyUsedPct ?? null, weeklyResetsAt: a.weeklyResetsAt ?? null,
    models: a.models.filter((m) => allowed(a.driver, m.id) || (a.driver === 'cursor' && /^(grok|default)/.test(m.id))),
  })).filter((a) => a.models.length);
}

/** Check a pick against a machine's live catalogue. Returns it as CLI flags and as an MCP model selection. */
export function resolvePick(accs, pick) {
  const model = pickable(accs).find((a) => a.id === pick?.account)?.models.find((m) => m.id === pick.model);
  if (!model) throw new Error('That model is not available on that account');
  if (pick.effort && !model.effort?.values.includes(pick.effort)) throw new Error('That effort is not available on that model');
  return {
    flags: ['--provider', pick.account, '--model', pick.model, ...(pick.effort ? ['--option', `${model.effort.id}=${pick.effort}`] : [])],
    selection: { instanceId: pick.account, model: pick.model, ...(pick.effort ? { options: { [model.effort.id]: pick.effort } } : {}) },
  };
}
