import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './run.js';

const SKILL = process.env.ROUTING_SKILL || join(homedir(), '.claude2/skills/model-routing-guide');

/** Read the tier table out of the guide itself, so editing the guide changes the routing here. */
export function parseTiers(markdown) {
  const tiers = {};
  for (const line of markdown.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    const tier = cells[2]?.match(/^\*\*Tier (\d)\b/);
    if (!tier || cells.length < 6) continue;
    tiers[tier[1]] = [...cells[4].matchAll(/(newest )?`([^`]+)`/g)].map((m) => ({ pattern: m[2], newest: Boolean(m[1]) }));
  }
  if (Object.keys(tiers).length !== 4) throw new Error('Could not read the four tiers from the model routing guide');
  return tiers;
}

const matches = (pattern, id) => new RegExp(`^${pattern.replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`).test(id);
const version = (id) => (id.match(/\d+/g) ?? []).map(Number);
const newer = (a, b) => {
  const [x, y] = [version(a), version(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
};

/** The guide's hard rule: each model family only through its own provider. */
export function allowed(driver, model) {
  if (driver === 'claudeAgent') return model.startsWith('claude-');
  if (driver === 'antigravity') return model.startsWith('gemini-');
  if (driver === 'codex') return model.startsWith('gpt-');
  return false;
}

/** The guide leaves effort open; harder work inside a tier, or high stakes, gets more of it. */
export const effortFor = (c, stakes = 0) => (stakes >= 2 || [5, 7, 9, 10].includes(c) ? 'high' : 'medium');

export function candidates(accs, tiers, effort) {
  const out = [];
  for (const a of accs) {
    const ids = a.models.map((m) => m.id).filter((id) => allowed(a.driver, id));
    for (const [tier, patterns] of Object.entries(tiers)) {
      for (const { pattern, newest } of patterns) {
        let hits = ids.filter((id) => matches(pattern, id));
        if (newest) hits = hits.sort(newer).slice(0, 1);
        for (const model of hits) {
          const option = a.models.find((m) => m.id === model).effort;
          if (!option) continue; // no effort setting: score.py cannot price it
          out.push({
            account: a.id, model, tier: Number(tier), effort: option.values.includes(effort) ? effort : 'medium',
            sessionUsedPct: a.sessionUsedPct ?? null, sessionResetsAt: a.sessionResetsAt ?? null,
            weeklyUsedPct: a.weeklyUsedPct ?? null, weeklyResetsAt: a.weeklyResetsAt ?? null,
            limitReached: a.limitReached ?? false, forecastHit: a.forecastHit ?? false,
          });
        }
      }
    }
  }
  return out;
}

const tiers = async () => parseTiers(await readFile(join(SKILL, 'SKILL.md'), 'utf8'));

/** Best models for a job on one machine's accounts. */
export async function route(accs, c, stakes = 0) {
  if (!Number.isInteger(c) || c < 1 || c > 10) throw new Error('Complexity must be 1 to 10');
  const input = JSON.stringify({ complexity: c, candidates: candidates(accs, await tiers(), effortFor(c, stakes)) });
  const score = async (...flags) => JSON.parse(await run('python3', [join(SKILL, 'score.py'), ...flags], { input }));
  let result = await score();
  let weaker = false;
  if (!result.ranked.length) { result = await score('--allow-weaker'); weaker = true; }
  return { complexity: c, tier: result.requiredTier, weaker, ranked: result.ranked.slice(0, 6) };
}

/**
 * Choose a machine, then a model on it. A machine is passed over when it could only offer weaker models
 * and another could do better. A fixed env is respected.
 */
export async function choose(ranking, accountsOf, { c, stakes, env }) {
  const open = ranking.filter((m) => m.ok && (!env || m.id === env));
  if (!open.length) throw new Error(env ? `That machine cannot take it: ${ranking.find((m) => m.id === env)?.reasons[0] ?? 'not linked'}` : 'No machine that has this project is available');
  let fallback = null;
  for (const m of open) {
    const r = await route(accountsOf(m.id), c, stakes);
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
