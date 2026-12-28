import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = homedir();
const T3 = process.env.T3CODE_HOME || join(HOME, '.t3');
const FRESH_MS = 15 * 60_000; // the routing guide's limit for trusting T3's cache
const json = async (p) => JSON.parse(await readFile(p, 'utf8'));
export const expand = (p) => (p?.startsWith('~') ? join(HOME, p.slice(1)) : p);

/** Every enabled T3 account with its model catalogue and live limits. */
export async function accounts() {
  const settings = await json(join(T3, 'userdata/settings.json'));
  const out = [];
  for (const [id, cfg] of Object.entries(settings.providerInstances ?? {})) {
    if (cfg.enabled === false) continue;
    let cache;
    try { cache = await json(join(T3, 'caches', `${id}.json`)); } catch { continue; }
    if (cache.enabled === false) continue;
    const mayRead = cfg.usageAccess !== 'denied'; // the owner's setting in T3, which covers the live lookup too
    let limits = mayRead ? fromCache(cache.usageLimits) : {};
    if (mayRead && cfg.driver === 'codex' && limits.weeklyUsedPct == null && limits.sessionUsedPct == null) limits = await codexLimits(expand(cfg.config?.homePath) ?? join(HOME, '.codex'));
    out.push({
      id, driver: cfg.driver, label: cfg.displayName || cache.displayName || id,
      home: expand(cfg.config?.homePath) ?? null,
      models: cache.models.map((m) => ({ id: m.slug, name: m.name || m.slug, effort: effortOption(m) })),
      ...limits,
    });
  }
  return out;
}

function effortOption(model) {
  const d = model.capabilities?.optionDescriptors?.find((o) => ['effort', 'reasoningEffort', 'thought_level', 'reasoning_effort'].includes(o.id));
  return d ? { id: d.id, values: d.options.map((o) => o.id), default: d.options.find((o) => o.isDefault)?.id } : null;
}

export function fromCache(usage, now = Date.now()) {
  const fresh = now - Date.parse(usage?.checkedAt) <= FRESH_MS; // false for a missing or unreadable date
  if (!fresh || !usage.windows?.length) return {};
  const own = usage.windows.filter((w) => !w.id.startsWith('3p-')); // Antigravity's Claude/GPT quota is never routed to
  const session = own.find((w) => w.kind === 'session');
  const weekly = own.find((w) => w.kind === 'weekly');
  return limits(session, weekly, now);
}

function limits(session, weekly, now) {
  return {
    sessionUsedPct: session?.usedPercent ?? null, sessionResetsAt: session?.resetsAt ?? null,
    weeklyUsedPct: weekly?.usedPercent ?? null, weeklyResetsAt: weekly?.resetsAt ?? null,
    forecastHit: onPaceToRunOut(session, now) || onPaceToRunOut(weekly, now),
  };
}

/** Straight-line projection past 100% before the reset. Ignored early in a window, when it is noise. */
export function onPaceToRunOut(w, now = Date.now()) {
  if (!w?.resetsAt || !w.windowDurationMins || !w.usedPercent) return false;
  const elapsed = 1 - (Date.parse(w.resetsAt) - now) / (w.windowDurationMins * 60_000);
  return elapsed > 0.15 && elapsed <= 1 && w.usedPercent / elapsed > 100;
}

const codex = new Map(); // home -> the last answer for the account signed in there
async function codexLimits(home) {
  const auth = await json(join(home, 'auth.json')).catch(() => null);
  const tokens = auth?.tokens;
  if (!tokens?.access_token || !tokens.account_id) return {};
  const account = tokens.account_id;
  const had = codex.get(home);
  if (had && had.account === account && Date.now() - had.at < 5 * 60_000) return had.value;
  let value = {};
  try {
    const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      headers: { authorization: `Bearer ${tokens.access_token}`, 'chatgpt-account-id': tokens.account_id, 'user-agent': 'codex-cli' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { rate_limit: r } = await res.json();
    const windows = [r?.primary_window, r?.secondary_window].filter(Boolean).map((w) => ({
      usedPercent: w.used_percent, resetsAt: new Date(w.reset_at * 1000).toISOString(), windowDurationMins: w.limit_window_seconds / 60,
    }));
    const weekly = windows.find((w) => w.windowDurationMins > 24 * 60);
    value = { ...limits(windows.find((w) => w !== weekly), weekly, Date.now()), limitReached: Boolean(r?.limit_reached) };
  } catch (e) { console.warn('codex limits unavailable:', e.message); }
  codex.set(home, { account, at: Date.now(), value });
  return value;
}
