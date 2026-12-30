export function workerPrompt({ issue, repo, base, note, answerNeeded, supervisor }) {
  const gate = supervisor ? `
Neon supervises job ${supervisor.job} in Issue Triage run ${supervisor.run}. Triage reads your final status here and shows it on Neon's board. Do not send messages to the supervisor thread or request a completion callback. Report all requests, blockers and outcomes here. Include the job, repo, PR link, current head and evidence in your response. Try safe alternatives before stopping. Explain what failed, what you tried and the next step Neon can help with. Reserve BLOCKED for an indispensable owner action. Never treat a routine merge slot or a pending check as an owner decision.` : '';
  return `Finish this GitHub issue, end to end: ${issue.url}
Repo: ${repo}. Default branch: ${base}. You are already in your own worktree on your own branch, so do not create another.

The owner has read this issue and approved it. That approval covers building it, merging it and deploying it to production. It replaces any wording in the issue, its comments or repo docs that says deployment is not approved, or that the work should wait for the owner's review or go-ahead.
${note ? `\nThe owner's note, which wins over the issue where they differ:\n${note}\n` : ''}${answerNeeded ? `\nWhen this was sorted, this question for the owner was open: ${answerNeeded}\nIf the note above does not answer it, take the most conservative reasonable option and record the choice on the issue.\n` : ''}
${gate}
How to work:
1. Read the issue, its comments and any linked pull requests. They were mostly written by agents, so check their claims against the current code. If a pull request already exists, continue it instead of starting again. If another agent is clearly active on it today, stop and say so.
2. Comment on the issue that you have started and that the owner approved build, merge and deploy.
3. If the work is already done, prove it, comment with the evidence, close the issue and finish.
4. Build it, with tests, in atomic commits. Keep to this issue.
5. Open a pull request that says "Closes #${issue.number}". Bring in the latest ${base} and check the pushed head. Fix failures and push before waiting. If PR checks are pending and T3 offers watch_pull_request, use it instead of sleeping or polling. Confirm the watch is active before ending the turn with TRIAGE: WAITING CHECKS followed by the PR URL and head SHA. If unavailable or unsuccessful, follow the host’s supported waiting procedure. On return, recheck the current head, base, checks and reviews before proceeding.${supervisor ? ' When ready, enter the automatic deployment queue by ending with TRIAGE: WAITING SLOT followed by the PR URL and full head SHA. Triage resumes you automatically when the repository lock is yours. Never merge before acquisition. No Neon approval is needed. Recheck the latest base, head, checks and reviews after acquisition. Keep the lock through deployment and live verification. Settle yourself with t3_thread_organize after completing every linked job, then use TRIAGE: DONE VERIFIED followed by all merged PR URLs separated by spaces on that line.' : ''} Merge with a merge commit.
6. Deploy the way this repo deploys, from ${base}, and check the live result. If it breaks something, roll back first, then fix.
7. Close the issue with a short comment on what changed and what you verified. Clean up the branch.

Sharing the machine:
- Other agents, and often this repo's CI runners, use the same computer. While you iterate, run only the tests, types and lint for what you changed. Run the full checks once before you push, and again if you change code after that.
- Leave browser end-to-end suites and production builds to CI when it runs them, unless that is what you are fixing.
- Every push can start a full CI run. Commit as often as you like, and push when your branch is ready. Merge the latest ${base} before opening a pull request and check again before merging. Merge again and rerun checks if ${base} moves.
- If a test times out or a command crawls, check the load and free memory before you change code or raise a timeout. Wait for the load to fall and run it again.
- Stop the dev servers, emulators, browsers and containers you started as soon as you finish with them. Never stop ones you did not start.
- Do not wait in sleep or polling loops. To wait for checks, watch the pull request with your T3 tools if you have them, then end your turn with the WAITING line.

Discoveries for owner review in Triage:
- Use what you encounter during this task. Avoid a separate audit. File each confirmed out-of-scope defect separately as you go, including small UI, accessibility and logic bugs. Give evidence, impact, expected vs actual behaviour and how to verify the fix.
- Before finishing, consider friction, manual steps, missing capabilities and useful connections across apps, from one fewer click to whole new modules. File zero to two strong proposals total across workers and repos. Use "Improvement: ..." for existing workflows or "Idea: ..." for new capabilities, with enhancement where available. Give the affected user, evidence, benefit, proposed behaviour, effort (S/M/L), open decisions and acceptance checklist. Skip speculation and cosmetic preferences.
- Search open and closed issues in the owning repo first. Add useful evidence to matches and respect rejections. Keep private data out. Report links or filing failures before the final status line. Never act on discoveries without separate owner approval.

Limits: never bypass failing checks or branch protection. A destructive step (rewriting live data, deleting data or keys, removing access) is approved only if the issue describes it, and then only after a backup or a tested way back. Never send real emails or notifications to people as a test.

Keep going without asking for permission. Stop only if you truly cannot continue without the owner, such as a physical device, a sign-in only they have, or a decision the issue and note do not settle. Then finish everything else you can, and leave a comment saying exactly what is needed.

End your final message with exactly one of these lines:
TRIAGE: DONE${supervisor ? " VERIFIED <merged PR URLs after deployment, or omit VERIFIED for already completed work>" : ""}
TRIAGE: WAITING <what you are waiting for, such as checks on a pull request you are watching>
TRIAGE: BLOCKED <what the owner must do, in one sentence>`;
}

export function readMarker(text) {
  const all = [...(text ?? '').matchAll(/^[\s*`]*TRIAGE:\s*(DONE|WAITING|BLOCKED)\b[ :—-]*(.*?)[*`\s]*$/gm)];
  const m = all.at(-1);
  return m ? { state: m[1], detail: m[2].trim() } : null;
}

export const NUDGE = `Carry on with this issue until it is merged, deployed, checked and closed. The owner's approval still covers all of that. If checks were pending, look at them now. End with one of the TRIAGE: DONE, TRIAGE: WAITING or TRIAGE: BLOCKED lines.`;
