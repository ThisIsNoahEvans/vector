import { run } from './run.js';

function github(query) {
  return run('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query }), readOnly: true,
  }).then(JSON.parse);
}

// A fresh snapshot for planning. Never infer permission to merge from a rollup.
export async function lookup(refs, request = github) {
  if (!refs.length || refs.length > 20) throw new Error('Give 1 to 20 owner/repo#number references');
  const fields = refs.map((ref, i) => {
    const match = /^([\w-]+)\/([\w.-]+)#([1-9]\d*)$/.exec(ref);
    if (!match || +match[3] > 2147483647) throw new Error('Expected owner/repo#number');
    const [, owner, repo, number] = match;
    return `r${i}: repository(owner: "${owner}", name: "${repo}") {
      issueOrPullRequest(number: ${number}) {
        __typename
        ... on Issue { url state stateReason }
        ... on PullRequest {
          url state isDraft headRefOid baseRefName reviewDecision mergeCommit { oid }
          commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
        }
      }
    }`;
  });
  const { data, errors } = await request(`query { ${fields.join('\n')} }`);
  if (errors?.length) throw new Error('GitHub returned lookup errors. Retry separately.');
  return refs.map((ref, i) => {
    const item = data?.['r' + i]?.issueOrPullRequest;
    if (!item?.state || !item.url) throw new Error(`No result for ${ref}. Retry separately.`);
    return { ref, ...item };
  });
}
