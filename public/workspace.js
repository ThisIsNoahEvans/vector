// All icon data is authored here. Issue titles and machine reports are text nodes.
const icons = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  decide: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 8v4m0 4h.01',
  jobs: 'M2 12h5l3-8 4 16 3-8h5',
  later: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  hosts: 'M3 4h18v12H3zM8 20h8m-4-4v4',
  unhealthy: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1',
  waiting: 'M4 4h16v13H9l-5 4zM9 10h.01M12 10h.01M15 10h.01',
  ai: 'M12 2l2.7 7.3L22 12l-7.3 2.7L12 22l-2.7-7.3L2 12l7.3-2.7z',
  history: 'M4 20V9m5 11V4m6 16v-7m5 7V7',
  right: 'M9 5l7 7-7 7', add: 'M12 5v14M5 12h14',
  check: 'M5 12l4 4 10-10', external: 'M6 18 18 6M7 6h11v11',
};
const titles = { overview: 'Overview', decide: 'Issues', later: 'Later', jobs: 'Agents', hosts: 'Hosts', waiting: 'Waiting agents', unhealthy: 'Unhealthy hosts' };
export function route() {
  const key = location.hash?.slice(1);
  return Object.hasOwn(titles, key) ? key : 'overview';
}

export function createWorkspace({ $, h, fill, call, go, open, ago, toast, refresh }) {
  let fleet;
  let failure;
  const hosts = () => fleet?.hosts ?? [];
  const unhealthy = () => hosts().filter((p) => p.problems.length);
  const waiting = (jobs) => {
    if (failure) return [];
    const ids = new Set(jobs.filter((j) => j.state === 'needs_you').map((j) => j.thread_id).filter(Boolean));
    return (fleet?.waiting ?? []).filter((t) => !ids.has(t.threadId));
  };
  const icon = (name) => {
    const span = h('span', { class: 'v-icon', 'aria-hidden': 'true' });
    span.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[name] + '"/></svg>';
    return span;
  };
  const button = (label, onclick, cls = 'v-action', symbol) =>
    h('button', { type: 'button', class: cls, onclick }, symbol && icon(symbol), label);
  const count = (n) => h('span', { class: 'v-count' }, String(n ?? '–'));
  const inspect = (id, tab = 'machine') => '/inspect/#' + tab + '/' + encodeURIComponent(id);
  function replace(el, ...kids) {
    const index = [...el.querySelectorAll('a, button')].indexOf(document.activeElement);
    const top = el.scrollTop;
    fill(el, ...kids);
    if (index >= 0) el.querySelectorAll('a, button')[index]?.focus({ preventScroll: true });
    el.scrollTop = top;
  }

  async function read() {
    try {
      const data = await call('/api/overview', null, { quiet: true, timeout: 8000 });
      if (!Array.isArray(data.hosts)) throw new Error('No host report');
      fleet = data;
      failure = data.at && Date.now() - data.at > 45000 ? 'No recent sample from the hub.' : null;
    } catch (e) { failure = e.message; }
  }

  function frame(view, jobs, inbox, deferred) {
    const needs = jobs.filter((j) => j.state === 'needs_you').length + waiting(jobs).length;
    const tab = (key, n, label = titles[key], href) => h(href ? 'a' : 'button', {
      href, type: !href && 'button', 'data-page': key, 'aria-current': view === key ? 'page' : null,
      onclick: !href && (() => go(key)),
    }, icon(key), label, n !== undefined && count(n));
    $('#view-name').textContent = titles[view];
    document.title = titles[view] + ' · Vector';
    replace($('#tabs'), tab('overview'), h('span', {}, 'Work'), tab('decide', inbox), tab('jobs', jobs.length),
      tab('later', deferred), h('span', {}, 'Infrastructure'), tab('hosts', fleet ? hosts().length : null),
      tab('history', undefined, 'Performance', '/inspect/#machine/all/history'),
      tab('ai', undefined, 'AI usage', '/inspect/#ai/all/analytics'));
    replace($('#shortcuts'), tab('waiting', needs), tab('unhealthy', fleet && !failure ? unhealthy().length : null));
    for (const b of $('#shortcuts').children) b.classList.toggle('flagged', b.children[1]?.textContent !== '0' && b.children[1]?.textContent !== '–');
  }

  const head = (name, action, n) => h('div', { class: 'v-head' },
    h('h2', {}, name, n !== undefined && count(n)), action);
  const empty = (title, detail, action) => h('div', { class: 'v-empty' },
    h('strong', {}, title), detail && h('p', {}, detail), action);
  const chip = (name, kind = '') => h('span', { class: 'v-chip ' + kind }, name);
  const field = (name, value) => h('div', { class: 'v-metric' },
    h('span', {}, name), h('strong', {}, value == null ? '–' : value + '%'),
    h('span', { class: 'v-gauge' }, value != null && h('i', { style: 'width:' + value + '%', class: value >= 90 ? 'hot' : '' })));

  function hostRow(pc) {
    const live = pc.status === 'online' && !failure;
    const state = live ? pc.problems.length ? 'Warning' : 'Online' : failure ? 'Unknown' : pc.status;
    const name = h('div', { class: 'v-name' }, icon('hosts'), h('div', {}, h('strong', {}, pc.name),
      h('small', {}, [pc.platform, pc.transport === 'companion' ? 'Collector' : pc.transport].filter(Boolean).join(' · '))));
    const readings = ['cpu', 'memory', 'disk'].map((key, i) => field(['CPU', 'Memory', 'Disk'][i], pc[key]));
    return h('a', { class: 'v-host', href: inspect(pc.id) }, name, chip(state, live && !pc.problems.length ? 'good' : pc.problems.length ? 'bad' : ''),
      readings, icon('right'), (!live || pc.problems.length > 0) && h('span', { class: 'v-reason' },
        [!live && (pc.seen ? 'Last known · ' + ago(pc.seen) : 'No report yet'), ...pc.problems].filter(Boolean).join(' · ')));
  }

  function loadChart() {
    const data = fleet?.history?.filter((p) => [p.ts, p.cpuPct, p.memPct].every(Number.isFinite)) ?? [];
    const latest = data.at(-1);
    if (!latest) return null;
    const start = data[0].ts;
    const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const graph = h('div', { class: 'v-plot', role: 'img', 'aria-label': 'Hub CPU and memory, from ' + clock(start) + ' to ' + clock(latest.ts) });
    const points = (key) => data.map((p) => [1000 * (p.ts - start) / (latest.ts - start || 1), 100 - Math.min(100, Math.max(0, p[key]))].join(',')).join(' ');
    // Only finite numbers enter the SVG. Gaps on the time axis reflect the sampling interval.
    graph.innerHTML = '<svg viewBox="0 0 1000 100" preserveAspectRatio="none">' +
      ['memPct', 'cpuPct'].map((key) => '<polyline vector-effect="non-scaling-stroke" points="' + points(key) + '" class="' + key + '"/>').join('') + '</svg>';
    return h('section', { class: 'v-section v-chart' }, head('Hub activity', h('a', { href: inspect('local') + '/history' }, 'History', icon('right'))),
      h('div', { class: 'v-key' }, h('span', {}, 'CPU ', h('b', {}, Math.round(latest.cpuPct) + '%')),
        h('span', {}, 'Memory ', h('b', {}, Math.round(latest.memPct) + '%'))),
      data.length > 1 ? [graph, h('div', { class: 'v-axis' }, clock(start), h('span', {}, clock(latest.ts)))]
        : h('p', { class: 'muted' }, 'Collecting the next sample…'));
  }

  function issueRow(i) {
    const high = i.ai?.severity === 'high';
    return button([icon('decide'), h('span', {}, h('b', {}, i.title), h('small', {}, i.id, ' · ', ago(i.updatedAt))),
      high ? chip('High', 'bad') : i.ai?.type && chip(i.ai.type), icon('right')], () => { go('decide'); open(i.id); }, 'v-row');
  }
  function nativeWaiting(jobs) {
    return waiting(jobs).map((item) => h('a', { class: 'v-row', href: /^https?:\/\//.test(item.url) ? item.url : inspect(item.pcId, 'agents') },
      icon('waiting'), h('span', {}, h('b', {}, item.title), h('small', {}, item.pcName, ' · ', item.detail)), icon('external')));
  }
  function jobHost(j) {
    if (!j.thread_id) return null;
    const host = hosts().find((pc) => pc.threads?.some((t) => t.id === j.thread_id));
    return host && h('a', { href: inspect(host.id) }, host.name);
  }
  function draw(main, view, s, inbox) {
    const fleetError = failure && h('p', { class: 'v-error' }, 'Host data unavailable. ', failure, ' · ', button('Retry', refresh));
    const showAll = view === 'hosts';
    const bad = view === 'unhealthy';
    const list = bad ? unhealthy() : hosts();
    const hostPanel = h('section', { class: 'v-section v-fleet' },
      head(bad ? 'Needs attention' : 'Hosts', showAll ? button('Add host', pairHost, 'primary', 'add')
        : button(bad ? 'All hosts' : 'View hosts', () => go('hosts')), fleet ? list.length : undefined),
      fleetError, list.length ? list.map(hostRow) : !failure && (fleet ? empty('No unhealthy hosts', 'No current warnings from reporting hosts.') : empty('Checking hosts…')));
    if (showAll || bad) {
      const controls = showAll && h('div', { class: 'v-controls' },
        h('a', { href: '/inspect/#overview' }, 'Fleet overview'), h('a', { href: '/inspect/#agents' }, 'T3 threads'),
        h('a', { href: '/inspect/#machine/all/runners' }, 'CI runners'), h('a', { href: '/inspect/#storage' }, 'Storage'), h('a', { href: '/inspect/#ai/all/analytics' }, 'AI usage'),
        button('Manage collectors', manageCollectors));
      const active = failure ? [] : list.flatMap((p) => (p.threads ?? []).map((t) => {
        const j = s.jobs.find((j) => j.thread_id === t.id);
        return h('a', { class: 'v-row', href: j ? '#jobs' : inspect(p.id, 'agents') }, icon('jobs'),
          h('span', {}, h('b', {}, t.title), h('small', {}, p.name, ' · ', j?.issue_id || t.project || 'T3 Code')), chip(t.state), icon('right'));
      }));
      replace(main, h('div', { class: 'v-page' }, controls, hostPanel, showAll && !failure && loadChart(),
        active.length > 0 && h('section', { class: 'v-section' }, head('Active threads', null, active.length), active)));
      return;
    }
    const jobs = s.jobs.filter((j) => !['done', 'cancelled'].includes(j.state));
    const recent = jobs.sort((a, b) => Number(b.state === 'needs_you') - Number(a.state === 'needs_you')).slice(0, 5);
    const needs = nativeWaiting(jobs);
    const issues = h('section', { class: 'v-section' }, head('Issue queue', button('View issues', () => go('decide')), inbox.length),
      inbox.length ? inbox.slice(0, 6).map(issueRow) : fleet?.t3Installed === false
        ? empty('Set up your issue queue', 'Start T3 Code, add a GitHub project and restart Vector. You can monitor hosts now.', button('Open settings', () => $('#open-settings').click()))
        : empty('No issues to review', s.status.syncing ? 'Reading GitHub…' : 'Open issues from your T3 projects appear here.'));
    const workers = h('section', { class: 'v-section' }, head('Agents', button('View agents', () => go('jobs')), jobs.length),
      needs.slice(0, 3), recent.map((j) => button([icon('jobs'), h('span', {}, h('b', {}, j.title),
        h('small', {}, j.issue_id, j.pick?.label && ' · ' + j.pick.label)),
        chip(({ needs_you: 'Needs you', waiting: 'Checks' })[j.state] || j.state, j.state === 'needs_you' ? 'bad' : ''), icon('right')],
      () => go(j.state === 'needs_you' ? 'waiting' : 'jobs'), 'v-row')),
      !recent.length && !needs.length && empty('No active jobs', 'Approve an issue to start a worker.'));
    const setup = fleet?.t3Installed && !s.t3.connected && h('div', { class: 'v-setup' }, icon('jobs'),
      h('span', {}, h('b', {}, 'Connect T3 Code'), ' for supervised agents and linked environments.'),
      button('Settings', () => $('#open-settings').click()));
    replace(main, h('div', { class: 'v-page' }, setup,
      h('div', { class: 'v-split' }, h('div', {}, issues, workers), h('div', {}, hostPanel, !failure && loadChart()))));
  }

  function dialog(title, ...content) {
    const d = $('#pairing');
    fill(d, h('h2', { id: 'pair-title' }, title), ...content, button('Close', () => d.close(), ''));
    if (!d.open) d.showModal();
  }
  function pairHost() {
    const name = h('input', { placeholder: 'e.g. Build laptop', maxlength: '60', required: true });
    const submit = h('button', { class: 'primary' }, 'Create pairing code');
    submit.setAttribute('type', 'submit');
    const problem = h('p', { class: 'warn', role: 'alert' });
    const download = fleet?.collectorAvailable
      ? h('a', { href: '/vector-collector.zip', download: 'vector-collector.zip' }, 'Download collector ZIP')
      : h('p', {}, 'On the other machine, use the Vector repository or the collector ZIP.');
    dialog('Add a host', download, h('form', { onsubmit: async (event) => {
      event.preventDefault();
      if (!name.value.trim()) return name.focus();
      submit.disabled = true;
      try {
        const { code, expiresAt } = await call('/api/auth/pair', { label: name.value.trim() });
        if (!$('#pairing').open) return;
        const url = fleet?.gateway || (location.protocol === 'https:' ? location.origin : 'https://your-vector-host');
        dialog('Pair ' + name.value.trim(), download, h('p', {}, 'On the other machine, open the Vector folder with Node 24 installed and run'),
          h('pre', {}, 'npm run collector -- ' + url),
          !fleet?.gateway && location.protocol !== 'https:' && h('p', { class: 'warn' }, 'Replace the URL with this hub’s HTTPS address. Localhost only works on the hub.'),
          h('p', {}, 'Enter this single-use code when prompted. It expires at ' + new Date(expiresAt).toLocaleTimeString() + '.'),
          h('code', { class: 'v-code' }, code), h('p', {}, 'Keep the collector running. To reconnect later, run ', h('code', {}, 'npm run collector'), '.'));
      } catch (e) { problem.textContent = e.message; submit.disabled = false; }
    } }, h('label', {}, 'Host name', name), problem, submit));
  }
  async function manageCollectors() {
    try {
      const { companions } = await call('/api/auth/companions');
      dialog('Manage collectors', companions.length ? companions.map((pc) => h('div', { class: 'v-head' }, pc.label || pc.hostname,
        button('Revoke', async () => {
          if (!window.confirm('Disconnect ' + (pc.label || pc.hostname) + '? A new pairing code will be required.')) return;
          try { await call('/api/auth/companions/revoke', { id: pc.id }); await manageCollectors(); refresh(); }
          catch (e) { toast(e.message, { error: true }); }
        }))) : h('p', {}, 'No collectors paired yet.'), button('Add host', pairHost, 'primary'));
    } catch (e) { toast(e.message, { error: true }); }
  }
  return { read, frame, draw, jobHost, nativeWaiting };
}
