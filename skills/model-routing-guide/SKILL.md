---
name: model-routing-guide
description: Quantified T3 model-routing guide for Claude, Codex, and Antigravity. Scores (account, model, effort) choices on task complexity, quota cost, live limits, reset times, temporary promotions such as 2x usage, and work already assigned.
---

# T3 Model Routing Guide

The aim is the best quality and the most finished work from every subscription the owner pays for. That means the most suitable model for the task, at an effort worth its quota, on the account whose quota would otherwise go to waste.

`score.py` does the arithmetic and `models.json` holds the facts: model families, quota costs, bans, promotions and free resets. Do not score by hand, and do not rely on model names or limits you remember.

## 1. Score the task

Give 0 to 2 for each, and add them up. The minimum is 1.

| Dimension | 0 | 1 | 2 |
| --- | --- | --- | --- |
| **Reasoning** | Mechanical, one path | Some trade-offs | Open-ended design, hard debugging |
| **Stakes** | Easily undone | Multi-file feature | Security, production, live data |
| **Context** | 1 or 2 files | One module | Several modules or repos |
| **Tool load** | Single edit | Edit, test, fix | Many tools or agents |
| **Rework risk** | Right first time | Subtle constraints | Weaker model failed, or rework is costly |

| Complexity | Lowest tier allowed | Models |
| --- | --- | --- |
| 1–2 | 4, light | None allowed at present, so the cheapest suitable model from a higher tier |
| 3–5 | 3, focused | Gemini Helium or Hydrogen |
| 6–7 | 2, strong | Sonnet 5.6, GPT-6.2 Sol |
| 8–10 | 1, deep | Opus 5.6, Gemini Neon, GPT-6.3 Astra |

The tier is a floor, not a target. A stronger model is chosen when its quota is cheap or about to expire.

## 2. Get the ranking

```bash
python3 ~/.agents/skills/model-routing-guide/score.py --live --complexity 5 --stakes 1 --assigned claude_2=2
```

- `--live` reads every enabled account on this machine with its current limits. For another machine, pass its accounts on stdin (see `score.py --help`).
- `--assigned` is work you have already given an account in this batch. Limits lag behind, so without it a whole batch lands on one account.
- Take the top result, with the effort it gives. If it fails to start, take the next.
- Read `advice`. It lists free resets about to expire, promotions to recheck, and new models the guide does not cover yet. Pass on anything the owner must do. Never claim a reset yourself.
- If nothing qualifies, use `--allow-weaker` and expect to escalate.

The score is 45% quality (which counts for more on harder tasks), 25% quota cost after promotions, and 30% usage. Usage compares the quota left with the time left before the weekly reset, so an account with plenty left and a reset coming is used first.

## 3. Hard rules

- **Never use Gemini Carbon.** Use Neon. This holds even if Carbon is the only Gemini model with quota.
- **Never use, suggest or offer these**, for workers, subagents or anything else:
  - any Claude Haiku;
  - Claude 5.5 models or older, which includes every Fable up to 5.2;
  - GPT-6.2 Astra;
  - any GPT-6.1 model except Sol;
  - any GPT model older than 6.1.

  `models.json` enforces this with `never` (names) and `oldest` (lowest version allowed). Check any model you choose without `score.py` against both.
- Claude models only through Claude accounts, Gemini only through Antigravity, GPT only through Codex.
- Grok Build (`cursor`) only when the owner asks for it, or when every other account is exhausted.
- OpenCode and Qwen never.
- Never invent a limit. An unknown limit stays unknown.

## 4. While working

- **Effort:** higher effort costs much more for a small gain, most of all on Opus. Keep what the script gives. Raise it only after a failure.
- **Escalate** one step when a model misses constraints or fails verification, and hand over what was learned. Do not retry blindly. If a tier 1 model fails, try a tier 1 model from another provider, or raise the effort. `--escalate` adds a newer Claude Fable once one is allowed.
- **Split** a task when it mixes mechanical parts (3 or below) with design or review (7 or above), if the saving is worth the coordination.
- Neon Orchestrator is for managing threads, not for doing the work itself.

Before starting, report the complexity, the account, model and effort chosen, the limits used, and the runner-up.

## 5. Keeping this current

The newest version in each family is picked up on its own, so Opus 5.7 or GPT-6.4 Astra needs no edit. Promotions stop at their end date. Edit `models.json` when:

- `advice` names a model no family covers, or says the file is stale;
- a provider changes prices, starts a promotion or grants a reset.

Use official pages: [Claude models](https://platform.claude.com/docs/en/about-claude/models/overview), [Claude help](https://support.claude.com), [Codex pricing](https://learn.chatgpt.com/docs/pricing). Record the source and end date of each promotion, and update `checked`. `cost` is relative: Sonnet is 1.0, at $10 per million output tokens. `quality` is a judgement from public coding benchmarks.

Known gaps: Google publishes no quota figures, so Gemini costs follow list prices, and Helium is assumed to cost the same as Hydrogen.
