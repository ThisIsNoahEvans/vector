export function workerPrompt({ issue, repo, base, note, answerNeeded, supervisor }) {
  const gate = supervisor ? `
Neon supervises job ${supervisor.job} in Issue Triage run ${supervisor.run}. Send merge requests, blockers and the verified outcome to the supervisor using t3_thread_send with threadId ${supervisor.thread} and environmentId ${supervisor.env}. Include your job number, repo and PR. If delivery fails or the supervisor changes, leave your status here for the current supervisor to pick up.` : '';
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
5. Open a pull request that says "Closes #${issue.number}". Wait for the checks, fix what fails, bring in the latest ${base}.${supervisor ? ' Request the serial merge and deployment slot from Neon. You must wait for an explicit grant for this repo and PR before merging, even if local instructions say to merge automatically. If waiting, end the turn with TRIAGE: WAITING and the PR link. Recheck the base and checks after the grant.' : ''} Merge with a merge commit.
6. Deploy the way this repo deploys, from ${base}, and check the live result. If it breaks something, roll back first, then fix.
7. Close the issue with a short comment on what changed and what you verified. Clean up the branch.

Discoveries for owner review in Triage:
- Use what you encounter during this task. Avoid a separate audit. File each confirmed out-of-scope defect separately as you go, including small UI, accessibility and logic bugs. Give evidence, impact, expected vs actual behaviour and how to verify the fix.
- Before finishing, consider friction, manual steps, missing capabilities and useful connections across apps, from one fewer click to whole new modules. File zero to two strong proposals total across workers and repos. Use "Improvement: ..." for existing workflows or "Idea: ..." for new capabilities, with enhancement where available. Give the affected user, evidence, benefit, proposed behaviour, effort (S/M/L), open decisions and acceptance checklist. Skip speculation and cosmetic preferences.
- Search open and closed issues in the owning repo first. Add useful evidence to matches and respect rejections. Keep private data out. Report links or filing failures before the final status line. Never act on discoveries without separate owner approval.

Limits: never bypass failing checks or branch protection. A destructive step (rewriting live data, deleting data or keys, removing access) is approved only if the issue describes it, and then only after a backup or a tested way back. Never send real emails or notifications to people as a test.

Keep going without asking for permission. Stop only if you truly cannot continue without the owner, such as a physical device, a sign-in only they have, or a decision the issue and note do not settle. Then finish everything else you can, and leave a comment saying exactly what is needed.

End your final message with exactly one of these lines:
TRIAGE: DONE
TRIAGE: WAITING <what you are waiting for, such as checks on a pull request you are watching>
TRIAGE: BLOCKED <what the owner must do, in one sentence>`;
}

export function readMarker(text) {
  const all = [...(text ?? '').matchAll(/^[\s*`]*TRIAGE:\s*(DONE|WAITING|BLOCKED)\b[ :—-]*(.*?)[*`\s]*$/gm)];
  const m = all.at(-1);
  return m ? { state: m[1], detail: m[2].trim() } : null;
}

export const NUDGE = `Carry on with this issue until it is merged, deployed, checked and closed. The owner's approval still covers all of that. If checks were pending, look at them now. End with one of the TRIAGE: DONE, TRIAGE: WAITING or TRIAGE: BLOCKED lines.`;
