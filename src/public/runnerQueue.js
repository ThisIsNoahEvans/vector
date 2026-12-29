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
    const mix = fresh && q.queued && Number.isSafeInteger(q.heavy) && Number.isSafeInteger(q.light)
      ? `<span>${q.heavy} browser / E2E · ${q.light} light scans · ${q.queued - q.heavy - q.light} standard</span>` : '';
    const why = group.standby
      ? `<span>${group.standby} on standby · ${esc(standbyReason(pool, now))}</span>` : '';
    return `<div class="ci-pool"><strong>${esc(group.host)}</strong>
      <b class="num${fresh && q.queued ? ' ci-wait' : ''}">${label}</b>
      ${fresh ? `<small>${seconds}s ago</small>` : ''}${mix}${why}</div>`;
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
    ${detailed ? '<p>Sampled every 15 seconds. A job can qualify for both hosts. Some runs may appear later.</p>' : ''}</section>`;
}

const metric = n => Number.isFinite(n) && n >= 0 ? n.toFixed(1) : '—';
const seconds = n => !Number.isSafeInteger(n) || n < 0 ? '—' : n < 60 ? n + 's' : Math.floor(n / 60) + 'm ' + n % 60 + 's';

function timings(row) {
  return `<td>${Number.isSafeInteger(row?.jobs) ? row.jobs : '—'}</td><td>${seconds(row?.wait)}</td><td>${seconds(row?.duration)}</td>`;
}

export function historyPanel(runners, pools, now = Date.now()) {
  const hosts = new Map(runners.map(r => [r.pcId || 'local', r.host || 'This PC']));
  return Array.from(hosts, ([id, host]) => {
    const h = pools?.[id]?.history;
    const heading = `<h4>${esc(host)}</h4>`;
    if (!Array.isArray(h?.days) || !h.days[0]) return heading + '<p>History unavailable</p>';
    const latest = h.days[0];
    const outdated = age(h, now) >= 180 ? ' · Report out of date' : '';
    const daily = h.days.slice(0, 7).map((row, i) => {
      if (!row?.samples && !row?.jobs) return '';
      const label = i === 0 ? 'Last 24h' : `${i * 24}–${(i + 1) * 24}h ago`;
      return `<tr><th scope="row">${label}</th>${timings(row)}<td>${metric(row.cores)}</td><td>${metric(row.memory)}</td><td>${metric(row.load)}</td></tr>`;
    }).join('');
    const kinds = [['heavy', 'Browser / E2E'], ['standard', 'Standard'], ['light', 'Light scans']]
      .map(([key, label]) => h.classes?.[key]?.jobs
        ? `<tr><th scope="row">${label}</th>${timings(h.classes[key])}</tr>` : '').join('');
    const cols = '<th>Jobs</th><th>Start p95</th><th>Median runtime</th>';
    return `<section>${heading}<p>${esc(latest.samples)} resource samples in 24h · ${esc(h.pending ?? 0)} job timings pending${outdated}</p>
      <div class="ci-scroll" tabindex="0" role="region" aria-label="${esc(host)} performance history">
      <table><caption>Last seven days · peak resource use</caption><thead><tr><th>Period</th>${cols}<th>CPU cores</th><th>RAM GiB</th><th>Host load</th></tr></thead><tbody>${daily}</tbody></table>
      ${kinds ? `<table><caption>Last 24 hours by workload</caption><thead><tr><th>Workload</th>${cols}</tr></thead><tbody>${kinds}</tbody></table>` : ''}</div></section>`;
  }).join('');
}
