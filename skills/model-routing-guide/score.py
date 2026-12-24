#!/usr/bin/env python3
"""Choose (account, model, effort) for a task. Prints JSON, best first.

  score.py --live --complexity 5 [--stakes 2] [--assigned claude_2=3 ...]
      reads every enabled T3 account on this machine, with live limits.

  score.py < input.json
      for accounts gathered another way, such as on another machine:
      {"complexity": 5, "stakes": 0, "accounts": [
        {"id": "claude_2", "driver": "claudeAgent", "models": [{"id": "claude-opus-5-6", "efforts": ["low", "medium", "high"]}],
         "sessionUsedPct": 26, "sessionResetsAt": "2026-12-23T04:30:00Z",
         "weeklyUsedPct": 25, "weeklyResetsAt": "2026-12-24T06:00:00Z",
         "limitReached": false, "forecastHit": false, "assigned": 0,
         "resetCredits": {"count": 1, "expiresAt": "2026-12-25T07:59:00Z"}}]}

Use null for a limit that could not be read. "assigned" is work already given to the
account that its limits do not show yet. --allow-weaker keeps models below the required
tier. --escalate adds the models kept for tasks a tier 1 model has failed.

Models, costs and promotions live in models.json. The newest model in each family is used.
"""
import argparse
import json
import math
import os
import re
import sys
import urllib.request
from datetime import datetime, timezone
from fnmatch import fnmatchcase

HERE = os.path.dirname(os.path.realpath(__file__))
EFFORT = {"low": 0.7, "medium": 1.0, "high": 1.4}
WEIGHTS = {"quality": 0.45, "cost": 0.25, "usage": 0.30}
CHEAPEST = {4: 0.1, 3: 0.5, 2: 1.0, 1: 1.5}  # what a tier's work can cost at best
WEEK = 168
FRESH = 15 * 60


def clamp(x):
    return max(0.0, min(100.0, x))


def required_tier(c):
    return 4 if c <= 2 else 3 if c <= 5 else 2 if c <= 7 else 1


def stamp(value):
    """Epoch seconds from ISO 8601 or epoch (s or ms); None when missing."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return value / 1000 if value > 1e11 else value
    d = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()


def hours_until(value, now):
    t = stamp(value)
    return None if t is None or t < now else (t - now) / 3600


def version(model):
    return [int(n) for n in re.findall(r"\d+", model)]


def banned(model, cfg):
    """Forbidden by name, or older than the oldest version allowed for its maker."""
    return any(fnmatchcase(model, p) for p in cfg["never"]) or any(
        fnmatchcase(model, p) and version(model) < v for p, v in cfg["oldest"].items())


def pick_models(account, cfg):
    """The newest model of each family, plus any that no family or ban covers."""
    mine = [f for f in cfg["families"] if f["driver"] == account["driver"]]
    ids = {m["id"]: m.get("efforts") or [] for m in account["models"]}
    usable = [i for i in ids if not banned(i, cfg)]
    chosen, known = [], set()
    for f in mine:
        best = None
        for pattern in f["match"]:  # earlier patterns replace later ones
            hits = [i for i in usable if fnmatchcase(i, pattern)]
            known.update(hits)
            if hits and best is None:
                best = max(hits, key=version)
        if best:
            chosen.append((f, best, ids[best]))
    prefix = {"claudeAgent": "claude-", "antigravity": "gemini-", "codex": "gpt-"}.get(account["driver"])
    unlisted = [i for i in usable if prefix and i.startswith(prefix) and i not in known]
    return chosen, unlisted


def choose_effort(family, c, stakes, efforts):
    want = "low" if c <= 2 and stakes < 2 else "high" if c >= family["highFrom"] else "medium"
    if stakes >= 2 and c >= family["highFrom"] - 1:
        want = "high"
    return want if not efforts or want in efforts else "medium" if "medium" in efforts else None


def promotion(model, driver, cfg, now):
    best = None
    for p in cfg["promotions"]:
        live = stamp(p["starts"]) <= now and (p["ends"] is None or now < stamp(p["ends"]))
        if live and p["driver"] == driver and fnmatchcase(model, p["models"]) and (not best or p["multiplier"] > best["multiplier"]):
            best = p
    return best


def pool_of(a):
    """Accounts whose usage and reset match to the last digit are drawing on one allowance."""
    w = a.get("weeklyUsedPct")
    return (a["driver"], w, stamp(a.get("weeklyResetsAt"))) if w and w != int(w) else a["id"]


def usage_score(a, assigned, now):
    notes = []
    s, w = a.get("sessionUsedPct"), a.get("weeklyUsedPct")
    if w is None:
        notes.append("weekly usage unknown")
        score = 50.0
    else:
        left = 100 - w
        hours = hours_until(a.get("weeklyResetsAt"), now)
        # Quota left over at the reset is lost, so an account that is behind pace is worth more.
        surplus = left - (100 * min(hours, WEEK) / WEEK if hours is not None else 50)
        score = 50 + 0.8 * surplus
        if surplus >= 25:
            notes.append(f"{left:.0f}% left, resets in {hours:.0f}h: use it or lose it" if hours is not None else f"{left:.0f}% left")
        if left < 15 and not (hours is not None and hours < 12):
            score -= 30
            notes.append("nearly out for the week")
        credit = a.get("resetCredits") or {}
        expires = hours_until(credit.get("expiresAt"), now)
        if credit.get("count") and expires is not None and expires <= 72:
            score += 20
            notes.append(f"free full reset expires in {expires:.0f}h")
    if s is not None and 100 - s < 20 and (hours_until(a.get("sessionResetsAt"), now) or 0) > 1:
        score -= 30
        notes.append("little left in this session")
    if a.get("forecastHit"):
        score -= 15
        notes.append("on pace to run out")
    if assigned:
        score -= 8 * assigned
        notes.append(f"{assigned} tasks already assigned to its allowance")
    return clamp(score), notes


def rank(data, cfg, now, allow_weaker=False, escalate=False):
    c, stakes = data["complexity"], data.get("stakes") or 0
    if not isinstance(c, int) or not 1 <= c <= 10:
        raise SystemExit("complexity must be a whole number from 1 to 10")
    need = required_tier(c)
    load = {}
    for a in data["accounts"]:
        load[pool_of(a)] = load.get(pool_of(a), 0) + (a.get("assigned") or 0)
    ranked, excluded, unlisted = [], [], set()
    for a in data["accounts"]:
        chosen, new = pick_models(a, cfg)
        unlisted.update(new)
        full = a.get("limitReached") or (a.get("sessionUsedPct") or 0) >= 98 or (a.get("weeklyUsedPct") or 0) >= 98
        usage, notes = usage_score(a, load[pool_of(a)], now)
        for f, model, efforts in chosen:
            effort = choose_effort(f, c, stakes, efforts)
            why = ("limit reached" if full else f"below required tier {need}" if f["tier"] > need and not allow_weaker
                   else "kept for escalation" if f.get("escalationOnly") and not escalate else "no usable effort" if not effort else None)
            if why:
                excluded.append({"account": a["id"], "model": model, "reason": why})
                continue
            promo = promotion(model, a["driver"], cfg, now)
            burn = f["cost"] * EFFORT[effort] / (promo["multiplier"] if promo else 1)
            quality = clamp(100 - (100 - f["quality"]) * c / 5)  # quality matters more on harder work
            if f["tier"] > need:
                quality *= 0.5
            cost = clamp(80 - 20 * math.log2(burn / CHEAPEST[need]))
            total = WEIGHTS["quality"] * quality + WEIGHTS["cost"] * cost + WEIGHTS["usage"] * usage
            ranked.append({"account": a["id"], "model": model, "effort": effort, "tier": f["tier"], "score": round(total, 1),
                           "quality": round(quality, 1), "cost": round(cost, 1), "usage": round(usage, 1), "burn": round(burn, 2),
                           "notes": notes + ([promo["name"]] if promo else []) + (["below required tier: plan to escalate"] if f["tier"] > need else [])})
    ranked.sort(key=lambda r: (-r["score"], r["burn"], r["account"]))

    advice = []
    for a in data["accounts"]:
        credit = a.get("resetCredits") or {}
        hours = hours_until(credit.get("expiresAt"), now)
        if credit.get("count") and hours is not None and hours <= 72:
            advice.append(f"{a.get('label') or a['id']} has a free full reset that expires at {credit['expiresAt']}. Only the owner may claim it. Tell them, and use this account first until then.")
    for r in cfg.get("resets", []):
        if now < stamp(r["expires"]):
            advice.append(f"{r['name']}: each {r['driver']} account can clear its limits once before {r['expires']}, unless already used. Only the owner may claim it.")
    for p in cfg["promotions"]:
        if p["ends"] is None and now > stamp(p["recheckAfter"]):
            advice.append(f"Check whether '{p['name']}' still applies: {p['source']}")
    if unlisted:
        advice.append("New models that models.json does not cover, so they were not considered: " + ", ".join(sorted(unlisted)))
    if now - stamp(cfg["checked"]) > 30 * 86400:
        advice.append(f"models.json was last checked on {cfg['checked']}. Refresh it as SKILL.md section 5 describes.")
    return {"requiredTier": need, "ranked": ranked, "excluded": excluded, "advice": advice}


# --- Live accounts on this machine ---

def read(path):
    with open(os.path.expanduser(path)) as f:
        return json.load(f)


def window(w, now):
    """(used %, resets at, on pace to run out) for one usage window."""
    if not w:
        return None, None, False
    used, at, mins = w.get("usedPercent"), w.get("resetsAt"), w.get("windowDurationMins")
    left = hours_until(at, now)
    gone = 1 - left * 60 / mins if left is not None and mins else 0
    return used, at, bool(used and gone > 0.15 and used / gone > 100)


def codex_limits(home):
    t = read(os.path.join(home, "auth.json"))["tokens"]
    req = urllib.request.Request("https://chatgpt.com/backend-api/wham/usage", headers={
        "Authorization": "Bearer " + t["access_token"], "ChatGPT-Account-Id": t["account_id"], "User-Agent": "codex-cli"})
    with urllib.request.urlopen(req, timeout=10) as r:
        d = json.load(r)
    rl = d.get("rate_limit") or {}
    windows = [{"kind": "weekly" if w["limit_window_seconds"] > 86400 else "session", "usedPercent": w["used_percent"],
                "resetsAt": datetime.fromtimestamp(w["reset_at"], timezone.utc).isoformat(), "windowDurationMins": w["limit_window_seconds"] / 60}
               for w in (rl.get("primary_window"), rl.get("secondary_window")) if w]
    return windows, bool(rl.get("limit_reached"))


def live_accounts(now):
    root = os.environ.get("T3CODE_HOME", "~/.t3")
    out = []
    for id_, cfg in read(f"{root}/userdata/settings.json").get("providerInstances", {}).items():
        if cfg.get("enabled") is False or cfg.get("driver") not in ("claudeAgent", "antigravity", "codex"):
            continue
        try:
            cache = read(f"{root}/caches/{id_}.json")
        except (OSError, ValueError):
            continue
        if cache.get("enabled") is False:
            continue
        usage = {} if cfg.get("usageAccess") == "denied" else cache.get("usageLimits") or {}
        fresh = usage.get("checkedAt") and now - stamp(usage["checkedAt"]) < FRESH
        windows = [w for w in usage.get("windows") or [] if fresh and not w.get("id", "").startswith("3p-")]
        reached = False
        if cfg["driver"] == "codex" and not windows and cfg.get("usageAccess") != "denied":
            try:
                windows, reached = codex_limits((cfg.get("config") or {}).get("homePath") or "~/.codex")
            except Exception as e:
                print(f"codex limits unavailable: {type(e).__name__}", file=sys.stderr)
        by = {w["kind"]: w for w in windows}
        s, w = window(by.get("session"), now), window(by.get("weekly"), now)
        rc = usage.get("resetCredits") or {}
        out.append({"id": id_, "driver": cfg["driver"], "label": cfg.get("displayName") or id_,
                    "models": [{"id": m["slug"], "efforts": efforts_of(m)} for m in cache.get("models", [])],
                    "sessionUsedPct": s[0], "sessionResetsAt": s[1], "weeklyUsedPct": w[0], "weeklyResetsAt": w[1],
                    "forecastHit": s[2] or w[2], "limitReached": reached,
                    "resetCredits": {"count": rc.get("availableCount", 0), "expiresAt": rc.get("nextExpiresAt")}})
    return out


def efforts_of(model):
    for o in (model.get("capabilities") or {}).get("optionDescriptors") or []:
        if o["id"] in ("effort", "reasoningEffort", "thought_level", "reasoning_effort"):
            return [x["id"] for x in o["options"]]
    return []


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--live", action="store_true")
    p.add_argument("--complexity", type=int)
    p.add_argument("--stakes", type=int, default=0)
    p.add_argument("--assigned", nargs="*", default=[], metavar="ACCOUNT=N")
    p.add_argument("--allow-weaker", action="store_true")
    p.add_argument("--escalate", action="store_true")
    o = p.parse_args()
    now = datetime.now(timezone.utc).timestamp()
    if o.live:
        if o.complexity is None:
            p.error("--live needs --complexity")
        data = {"complexity": o.complexity, "stakes": o.stakes, "accounts": live_accounts(now)}
        given = dict(x.split("=") for x in o.assigned)
        for a in data["accounts"]:
            a["assigned"] = int(given.get(a["id"], 0))
    else:
        data = json.load(sys.stdin)
    cfg = read(os.path.join(HERE, "models.json"))
    json.dump(rank(data, cfg, now, o.allow_weaker, o.escalate), sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
