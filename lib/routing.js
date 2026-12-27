import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './run.js';

// An installed guide takes precedence as a unit. Never mix rules and scorers.
export const SKILL = process.env.ROUTING_SKILL || ['.claude2', '.agents', '.codex']
  .map(dir => join(homedir(), dir, 'skills/model-routing-guide')).find(dir => existsSync(dir))
  || join(import.meta.dirname, '../skills/model-routing-guide');

const rules = JSON.parse(readFileSync(join(SKILL, 'models.json'), 'utf8'));
const glob = (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
const never = rules.never.map(glob);
const oldest = Object.entries(rules.oldest).map(([p, v]) => [glob(p), v]);
const older = (model, [major, minor]) => {
  const [a = 0, b = 0] = (model.match(/\d+/g) ?? []).map(Number);
  return a < major || (a === major && b < minor);
};
/** Models the guide forbids: by name, such as Carbon, or for being too old. */
export const banned = (model) => never.some((r) => r.test(model)) || oldest.some(([r, v]) => r.test(model) && older(model, v));

/** The guide's hard rule: each model family only through its own provider, and nothing it forbids. */
export function allowed(driver, model) {
  if (banned(model)) return false;
  if (driver === 'claudeAgent') return model.startsWith('claude-');
  if (driver === 'antigravity') return model.startsWith('gemini-');
  if (driver === 'codex') return model.startsWith('gpt-');
  return false;
}

const SPENT = 98; // score.py stops using an account here
/** Whether automatic routing can use an account at all. */
const routable = (a) => a.models.some((m) => m.effort && allowed(a.driver, m.id));

/** Every account automatic routing can use on any machine, once each and soonest weekly reset first, for the owner to put in order. */
export function routableAccounts(machines) {
  const out = new Map();
  for (const m of machines) for (const a of m.reachable ? m.accounts : []) {
    const key = `${a.driver}|${a.label}`;
    if (routable(a) && !out.has(key)) out.set(key, { driver: a.driver, label: a.label, sessionUsedPct: a.sessionUsedPct ?? null, sessionResetsAt: a.sessionResetsAt ?? null, weeklyUsedPct: a.weeklyUsedPct ?? null, weeklyResetsAt: a.weeklyResetsAt ?? null,
      spent: Boolean(a.limitReached) || a.sessionUsedPct >= SPENT || a.weeklyUsedPct >= SPENT });
  }
  const reset = (a) => Date.parse(a.weeklyResetsAt) || Infinity;
  return [...out.values()].sort((a, b) => (reset(a) === reset(b) ? 0 : reset(a) - reset(b)) || a.label.localeCompare(b.label, 'en', { numeric: true }));
}

/**
 * Best models for a job on one machine's accounts. The guide's score.py decides; assigned counts work each account already has, by label.
 * priority is the owner's order of accounts. It only reorders what the guide allows, so it cannot bring back a banned, weaker or exhausted choice.
 */
export async function route(accs, c, stakes = 0, assigned = {}, priority = []) {
  if (!Number.isInteger(c) || c < 1 || c > 10) throw new Error('Complexity must be 1 to 10');
  const input = JSON.stringify({ complexity: c, stakes, accounts: accs.map((a) => ({
    ...a, assigned: assigned[a.label] ?? 0, models: a.models.filter((m) => m.effort && allowed(a.driver, m.id)).map((m) => ({ id: m.id, efforts: m.effort.values })),
  })) });
  const score = async (...flags) => JSON.parse(await run('python3', [join(SKILL, 'score.py'), ...flags], { input, readOnly: true }));
  let result = await score();
  let weaker = false;
  if (!result.ranked.length) { result = await score('--allow-weaker'); weaker = true; }
  const place = new Map(accs.map((a) => [a.id, priority.findIndex((p) => p.driver === a.driver && p.label === a.label)]));
  const ranked = result.ranked.map((r) => ({ ...r, priority: place.get(r.account) >= 0 ? place.get(r.account) : null }))
    .sort((a, b) => (a.priority ?? Infinity) === (b.priority ?? Infinity) ? 0 : (a.priority ?? Infinity) - (b.priority ?? Infinity));
  return { complexity: c, tier: result.requiredTier, weaker, ranked: ranked.slice(0, 6), advice: result.advice };
}

/**
 * Choose a machine, then a model on it. A machine is passed over when it could only offer weaker models
 * and another could do better, or when another with as much room has an account the owner put first. A fixed env is respected.
 */
export async function choose(ranking, accountsOf, { c, stakes, env, assigned, priority = [] }) {
  const open = ranking.filter((m) => m.ok && (!env || m.id === env));
  if (!open.length) throw new Error(env ? `That machine cannot take it: ${ranking.find((m) => m.id === env)?.reasons[0] ?? 'not linked'}` : 'No machine that has this project is available');
  let fallback = null;
  let best = null;
  for (const m of open) {
    if (best && m.ready !== best.ready) break; // a full machine is not worth waiting for
    const r = await route(accountsOf(m.id), c, stakes, assigned, priority);
    if (r.ranked.length && !r.weaker) {
      const place = r.ranked[0].priority ?? Infinity;
      if (!best || place < best.place) best = { place, ready: m.ready, choice: { env: m.id, ...r } };
      if (!priority.length || place === 0) break;
    }
    if (!fallback || (!fallback.ranked.length && r.ranked.length)) fallback = { env: m.id, ...r };
  }
  return best?.choice ?? fallback;
}

/** Everything that may be picked by hand. Grok only appears here, never as a suggestion; OpenCode never does. */
export function pickable(accs) {
  return accs.map((a) => ({
    id: a.id, label: a.label, sessionUsedPct: a.sessionUsedPct ?? null, weeklyUsedPct: a.weeklyUsedPct ?? null, weeklyResetsAt: a.weeklyResetsAt ?? null,
    models: a.models.filter((m) => allowed(a.driver, m.id) || (a.driver === 'cursor' && /^grok/.test(m.id))),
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
