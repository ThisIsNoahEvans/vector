export function workerPrompt({ issue, repo, base, note, answerNeeded }) {
  return `Finish this GitHub issue, end to end: ${issue.url}
Repo: ${repo}. Default branch: ${base}. You are already in your own worktree on your own branch, so do not create another.

The owner has read this issue and approved it. That approval covers building it, merging it and deploying it to production. It replaces any wording in the issue, its comments or repo docs that says deployment is not approved, or that the work should wait for the owner's review or go-ahead.
${note ? `\nThe owner's note, which wins over the issue where they differ:\n${note}\n` : ''}${answerNeeded ? `\nWhen this was sorted, this question for the owner was open: ${answerNeeded}\nIf the note above does not answer it, take the most conservative reasonable option and record the choice on the issue.\n` : ''}
How to work:
1. Read the issue, its comments and any linked pull requests. They were mostly written by agents, so check their claims against the current code. If a pull request already exists, continue it instead of starting again. If another agent is clearly active on it today, stop and say so.
2. Comment on the issue that you have started and that the owner approved build, merge and deploy.
3. If the work is already done, prove it, comment with the evidence, close the issue and finish.
4. Build it, with tests, in atomic commits. Keep to this issue. File separate issues for real problems that someone would notice, and for up to two concrete ideas for features or improvements that its users would value, titled "Idea: ...". Check open and closed issues first. Do not build them, and do not file polish or code tidying.
5. Open a pull request that says "Closes #${issue.number}". Wait for the checks, fix what fails, bring in the latest ${base}, then merge with a merge commit.
6. Deploy the way this repo deploys, from ${base}, and check the live result. If it breaks something, roll back first, then fix.
7. Close the issue with a short comment on what changed and what you verified. Clean up the branch.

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
