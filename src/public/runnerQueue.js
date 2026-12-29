import { esc } from './fmt.js';

function age(sample, now) {
  const seconds = Math.floor(now / 1000) - sample?.at;
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : Infinity;
}

export function standbyReason(pool, now = Date.now()) {
  const decision = pool?.decision;
  if (!decision) return 'Autoscaler report unavailable';
  if (age(decision, now) >= 60) return 'Autoscaler report out of date';
  return decision.reason || 'Waiting for the next autoscaler check';
}

export function queuePanel(runners, pools, detailed = false, now = Date.now()) {
  if (!runners.length) return '';
  const groups = new Map();
  for (const r of runners) {
    const id = r.pcId || 'local';
    if (!groups.has(id)) groups.set(id, { host: r.host || 'This PC', standby: 0 });
    if (r.state === 'standby') groups.get(id).standby++;
  }
  const rows = Array.from(groups, ([id, group]) => {
    const pool = pools?.[id];
    const q = pool?.queue;
    const seconds = age(q, now);
    const valid = Number.isSafeInteger(q?.queued) && q.queued >= 0;
    const fresh = valid && seconds < 90;
    const label = !valid ? 'Queue unavailable' : !fresh ? 'Queue out of date' : q.queued + ' waiting';
    const why = group.standby
      ? `<span>${group.standby} on standby · ${esc(standbyReason(pool, now))}</span>` : '';
    return `<div class="ci-pool"><strong>${esc(group.host)}</strong>
      <b class="num${fresh && q.queued ? ' ci-wait' : ''}">${label}</b>
      ${fresh ? `<small>${seconds}s ago</small>` : ''}${why}</div>`;
  });
  const org = runners.find(r => !r.pcId && r.scopeKind === 'org')?.repo;
  const local = pools?.local;
  const runs = detailed && org && age(local?.queue, now) < 90
    ? (local.runs || []).filter(run => age(run, now) < 90) : [];
  const links = runs.map(run => {
    const href = `https://github.com/${encodeURIComponent(org)}/${encodeURIComponent(run.repo)}/actions/runs/${run.id}`;
    const counts = [run.pc && `PC ${run.pc}`, run.server && `Server ${run.server}`].filter(Boolean);
    return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(run.repo)} #${esc(run.id)} <span>${esc(counts.join(' · '))}</span></a>`;
  }).join('');
  return `<section class="ci-queue"><h3>CI queue</h3>${rows.join('')}
    ${links ? `<div class="ci-runs">${links}</div>` : ''}
    ${detailed ? '<p>Sampled every 30 seconds. A job can qualify for both hosts. Some runs may appear later.</p>' : ''}</section>`;
}
