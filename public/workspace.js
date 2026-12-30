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
  storage: 'M3 7c0-5 18-5 18 0v10c0 5-18 5-18 0zM3 7c0 5 18 5 18 0M3 12c0 5 18 5 18 0',
  machine: 'M4 4h16v16H4zM9 9h6v6H9zM8 2v2m8 0V2M8 20v2m8-2v2M2 8h2m-2 8h2m16-8h2m-2 8h2',
  agents: 'M5 8h14a2 2 0 0 1 2 2v8H3v-8a2 2 0 0 1 2-2zM12 4v4m-4 4v2m8-2v2M1 13h2m18 0h2',
  runners: 'M3 12h5l4-9 3 9h6M3 17h18M3 21h10',
  more: 'M4 6h16M4 12h16M4 18h16',
  check: 'M5 12l4 4 10-10', external: 'M6 18 18 6M7 6h11v11',
};
const titles = { overview: 'Overview', decide: 'Issues', later: 'Later', jobs: 'Agents', hosts: 'Hosts', waiting: 'Waiting agents', unhealthy: 'Unhealthy hosts' };
const sections = { host: 'Host details', machine: 'System', history: 'Performance', runners: 'CI runners', storage: 'Storage', agents: 'T3 activity', ai: 'AI usage', alerts: 'Alerts' };
function section() {
  const [tab, , sub] = location.hash.slice(1).split('/');
  return tab === 'machine' && ['history','runners'].includes(sub) ? sub : tab;
}
export function route() {
  const key = location.hash?.slice(1);
  if (['host', 'ai', 'machine', 'agents', 'storage', 'alerts'].includes(key?.split('/')[0])) return 'telemetry';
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
  const inspect = (id, tab = 'host') => '#' + tab + '/' + encodeURIComponent(id);
  // Retain the actual buttons, links and chart while their panels update.
  // Reconcile only inert layout containers. Leaf controls own their listeners.
  function update(previous, next) {
    if (previous.isEqualNode(next)) return;
    if (previous.setSamples && next.setSamples) {
      previous.setSamples(next.samples);
      return;
    }
    if (previous.className === next.className && !previous.hasAttribute('aria-label')
      && previous.childElementCount === next.childElementCount
      && previous.matches('.v-page, .v-split, .v-column, .v-section, .host-summary')) {
      const incoming = [...next.children];
      [...previous.children].forEach((child, i) => update(child, incoming[i]));
    } else previous.replaceWith(next);
  }
  function replace(el, next) {
    const before = document.activeElement;
    const key = el.contains(before) && before.getAttribute('data-key');
    const top = el.scrollTop;
    const previous = el.firstElementChild;
    if (previous && el.childElementCount === 1) update(previous, next);
    else fill(el, next);
    if (key && !before.isConnected) [...el.querySelectorAll('[data-key]')].find(e => e.dataset.key === key)?.focus({ preventScroll: true });
    if (el.scrollTop !== top) el.scrollTop = top;
  }

  let inflight;
  function read() {
    if (inflight) return inflight;
    inflight = (async () => {
      const before = failure;
      try {
        const data = await call('/api/overview', null, { quiet: true, timeout: 8000 });
        if (!Array.isArray(data.hosts)) throw new Error('No host report');
        failure = data.at && Date.now() - data.at > 45000 ? 'No recent sample from the hub.' : null;
        const changed = !data.at || data.at !== fleet?.at || before !== failure;
        fleet = data;
        return changed;
      } catch (e) { failure = e.message; return failure !== before; }
    })().finally(() => { inflight = null; });
    return inflight;
  }

  // The host selected in the toolbar travels with every infrastructure link.
  function pathsFor(scope) {
    const id = encodeURIComponent(scope);
    return { machine: '#machine/' + id, history: '#machine/' + id + '/history', agents: '#agents/' + id,
      ai: '#ai/' + id + '/analytics', runners: '#machine/' + id + '/runners', storage: '#storage/' + id };
  }
  let navReady = false;
  function frame(view, jobs, inbox, deferred) {
    const needs = jobs.filter((j) => j.state === 'needs_you').length + waiting(jobs).length;
    const key = view === 'telemetry' ? section() : view;
    const selected = key === 'host' || key === 'unhealthy' ? 'hosts' : key === 'waiting' ? 'jobs' : key;
    const hash = location.hash?.split('/')[1];
    const pc = view === 'telemetry' && (hosts().find(p => encodeURIComponent(p.id) === hash)
      || (hosts().length === 1 && (!hash || hash === 'all') ? hosts()[0] : null));
    const paths = pathsFor(pc?.id || 'all');
    if (!navReady) {
      const tab = (item, badge = false) => h(paths[item] ? 'a' : 'button', {
        href: paths[item], type: !paths[item] && 'button', 'data-page': item,
        onclick: !paths[item] && (() => go(item)),
      }, icon(item), titles[item] || sections[item], badge && count(0));
      fill($('#tabs'), tab('overview'), h('span', {}, 'Work'), tab('decide', true), tab('jobs', true), tab('later', true),
        h('span', {}, 'Infrastructure'), tab('hosts', true), tab('machine'), tab('history'), tab('agents'), tab('ai'), tab('runners'), tab('storage'));
      fill($('#shortcuts'), tab('waiting', true), tab('unhealthy', true));
      fill($('#quick-nav'), tab('overview'), tab('decide'), tab('jobs'), tab('hosts'),
        button([icon('more'), 'More'], () => $('#menu').click(), 'mobile-more'));
      navReady = true;
    }
    const counts = { waiting: needs, unhealthy: fleet && !failure ? unhealthy().length : '–', hosts: fleet ? hosts().length : '–',
      decide: inbox, jobs: jobs.length, later: deferred };
    for (const nav of [$('#tabs'), $('#shortcuts'), $('#quick-nav')]) {
      for (const b of nav.querySelectorAll('[data-page]')) {
        const item = b.dataset.page;
        if (paths[item] && b.getAttribute('href') !== paths[item]) b.setAttribute('href', paths[item]);
        if (item === (nav.id === 'shortcuts' ? key : selected)) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
        const badge = b.querySelector('.v-count');
        if (badge && badge.textContent !== String(counts[item])) badge.textContent = counts[item];
        if (nav.id === 'shortcuts') b.classList.toggle('flagged', counts[item] > 0);
      }
    }
    const title = key === 'host' && !pc && hosts().length > 1 ? 'Fleet overview' : titles[key] || sections[key] || 'Hosts';
    if ($('#view-name').textContent !== title) $('#view-name').textContent = title;
    if (document.title !== title + ' · Vector') document.title = title + ' · Vector';
    if (view === 'telemetry') {
      const back = $('#host-summary-link');
      back.hidden = key === 'host';
      back.href = inspect(pc?.id || 'all');
      hostLead(jobs, pc, paths);
    }
  }

  function hostLead(jobs, pc, paths) {
    const root = $('#host-lead');
    root.hidden = section() !== 'host' || !pc;
    if (root.hidden) return;
    if ($('#telemetry').dataset.stream === 'paused' && root.dataset.host === pc.id) return;
    root.dataset.host = pc.id;
    const active = pc.status === 'online' && !failure;
    const threads = active ? pc.threads : null;
    const note = failure || pc.problems.join(' · ') || (active ? 'No current warnings' : 'Awaiting a report');
    const metrics = h('div', { class: 'host-metrics' },
      ...['CPU', 'Memory', 'Disk'].map((k, n) => field(k, [pc.cpu, pc.memory, pc.disk][n])));
    const description = h('div', { class: 'host-heading' }, h('h2', {}, pc.name),
      chip(active ? pc.problems.length ? 'Warning' : 'Online' : failure ? 'Unknown' : pc.status, active && !pc.problems.length ? 'good' : 'bad'));
    const details = h('div', { class: 'host-readings' }, description,
      h('p', { class: 'muted' }, [pc.platform, pc.transport === 'companion' ? 'Collector' : pc.transport,
        !active && pc.seen && 'Last known ' + ago(pc.seen)].filter(Boolean).join(' · ')), metrics,
      h('p', { class: active && !pc.problems.length ? 'healthy' : 'warn' }, note));
    const agents = h('div', { class: 'host-threads' }, h('div', { class: 'host-heading' },
      h('h2', {}, 'Active agents', threads && count(threads.length)), h('a', { href: inspect(pc.id, 'agents') }, 'T3 activity')),
      threads?.length ? threads.slice(0, 3).map(t => {
        const job = jobs.find(j => j.thread_id === t.id);
        return h('a', { class: 'thread-link', href: job ? job.state === 'needs_you' ? '#waiting' : '#jobs' : inspect(pc.id, 'agents'),
          'data-key': 'thread-' + t.id }, icon('jobs'), h('span', {}, t.title || t.project || 'T3 Code'), chip(t.state));
      }) : h('p', { class: 'muted' }, threads ? 'No agents running on this host.' : 'Live agent data unavailable.'));
    const links = h('nav', { class: 'host-jumps', 'aria-label': 'Inspect host' },
      Object.entries(paths).map(([name, href]) => h('a', { href, 'data-key': 'inspect-' + name }, icon(name), sections[name])));
    replace(root, h('div', { class: 'host-summary' }, details, agents, links));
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
    return h('a', { class: 'v-host', href: inspect(pc.id), 'data-key': 'host-' + pc.id }, name, chip(state, live && !pc.problems.length ? 'good' : pc.problems.length ? 'bad' : ''),
      readings, icon('right'), (!live || pc.problems.length > 0) && h('span', { class: 'v-reason' },
        [!live && (pc.seen ? 'Last known · ' + ago(pc.seen) : 'No report yet'), ...pc.problems].filter(Boolean).join(' · ')));
  }

  function activityPlot(samples, clock) {
    const plot = h('div', { class: 'v-plot', role: 'slider', tabindex: '0', 'data-key': 'hub-activity',
      'aria-label': 'Hub activity by time', 'aria-valuemin': 0 });
    const lines = h('div', { class: 'lines', 'aria-hidden': 'true' });
    const marker = h('span', { class: 'cursor', hidden: true });
    const output = h('output', { hidden: true, 'aria-hidden': 'true' });
    plot.append(lines, marker, output);
    let position = 0;
    let selectedTime;
    let x;
    const select = (index, visible = true) => {
      position = Math.max(0, Math.min(plot.samples.length - 1, index));
      const p = plot.samples[position];
      const text = clock(p.ts) + ' · CPU ' + Math.round(p.cpuPct) + '% · Memory ' + Math.round(p.memPct) + '%';
      plot.setAttribute('aria-valuenow', position);
      plot.setAttribute('aria-valuetext', text);
      selectedTime = visible ? p.ts : undefined;
      output.hidden = marker.hidden = !visible;
      if (!visible) return;
      output.textContent = text;
      const left = x(p) / 10;
      marker.style.left = left + '%';
      output.style.left = left + '%';
      output.style.transform = 'translateX(-' + left + '%)';
    };
    function closest(time) {
      const index = plot.samples.findIndex(p => p.ts >= time);
      if (index < 0) return plot.samples.length - 1;
      if (index && plot.samples[index].ts - time > time - plot.samples[index - 1].ts) return index - 1;
      return index;
    }
    plot.setSamples = data => {
      plot.samples = data;
      const start = data[0].ts;
      const end = data.at(-1).ts;
      x = p => 1000 * (p.ts - start) / (end - start || 1);
      const points = key => data.map(p => x(p).toFixed(2) + ',' + (100 - Math.min(100, Math.max(0, p[key]))).toFixed(2)).join(' ');
      const cpu = points('cpuPct');
      // Only finite numeric samples enter this static SVG template.
      lines.innerHTML = '<svg viewBox="0 0 1000 100" preserveAspectRatio="none">' +
        '<polygon class="fill" points="0,100 ' + cpu + ' 1000,100"/>' +
        '<polyline vector-effect="non-scaling-stroke" class="memPct" points="' + points('memPct') + '"/>' +
        '<polyline vector-effect="non-scaling-stroke" class="cpuPct" points="' + cpu + '"/></svg>';
      plot.setAttribute('aria-valuemax', data.length - 1);
      select(selectedTime === undefined ? data.length - 1 : closest(selectedTime), selectedTime !== undefined);
    };
    plot.addEventListener('keydown', e => {
      const at = { ArrowLeft: position - 1, ArrowDown: position - 1, ArrowRight: position + 1,
        ArrowUp: position + 1, Home: 0, End: plot.samples.length - 1 }[e.key];
      if (at === undefined) return;
      e.preventDefault();
      select(at);
    });
    const inspectPoint = e => {
      const rect = plot.getBoundingClientRect();
      const start = plot.samples[0].ts;
      select(closest(start + (plot.samples.at(-1).ts - start) * (e.clientX - rect.left) / rect.width));
    };
    plot.addEventListener('pointermove', inspectPoint);
    plot.addEventListener('pointerdown', inspectPoint);
    plot.addEventListener('pointerleave', () => { if (document.activeElement !== plot) select(plot.samples.length - 1, false); });
    plot.addEventListener('focus', () => select(position));
    plot.addEventListener('blur', () => select(plot.samples.length - 1, false));
    plot.setSamples(samples);
    return plot;
  }

  function loadChart() {
    const data = fleet?.history?.filter((p) => [p.ts, p.cpuPct, p.memPct].every(Number.isFinite)) ?? [];
    const latest = data.at(-1);
    if (!latest) return null;
    const start = data[0].ts;
    const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return h('section', { class: 'v-section v-chart' }, head('Hub activity', h('a', { href: inspect('local', 'machine') + '/history' }, 'History', icon('right'))),
      h('div', { class: 'v-key' }, h('span', {}, 'CPU ', h('b', {}, Math.round(latest.cpuPct) + '%')),
        h('span', {}, 'Memory ', h('b', {}, Math.round(latest.memPct) + '%'))),
      data.length > 1 ? [activityPlot(data, clock), h('div', { class: 'v-axis' }, clock(start), h('span', {}, clock(latest.ts)))]
        : h('p', { class: 'muted' }, 'Collecting the next sample…'));
  }

  function issueRow(i) {
    const high = i.ai?.severity === 'high';
    const row = button([icon('decide'), h('span', {}, h('b', {}, i.title), h('small', {}, i.id, ' · ', ago(i.updatedAt))),
      high ? chip('High', 'bad') : i.ai?.type && chip(i.ai.type), icon('right')], () => { go('decide'); open(i.id); }, 'v-row');
    row.setAttribute('data-key', 'issue-' + i.id);
    return row;
  }
  function nativeWaiting(jobs) {
    return waiting(jobs).map((item) => h('a', { class: 'v-row', 'data-key': 'question-' + item.threadId, href: /^https?:\/\//.test(item.url) ? item.url : inspect(item.pcId, 'agents') },
      icon('waiting'), h('span', {}, h('b', {}, item.title), h('small', {}, item.pcName, ' · ', item.detail)), icon('external')));
  }
  function hostName(j) {
    return j.thread_id && hosts().find((pc) => pc.threads?.some((t) => t.id === j.thread_id));
  }
  function jobHost(j) {
    if (!j.thread_id) return null;
    const host = hostName(j);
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
        h('a', { href: '#host/all' }, 'Fleet overview'), h('a', { href: '#agents' }, 'T3 threads'),
        h('a', { href: '#machine/all/runners' }, 'CI runners'), h('a', { href: '#storage' }, 'Storage'), h('a', { href: '#ai/all/analytics' }, 'AI usage'),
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
      needs.slice(0, 3), recent.map((j) => {
        const row = button([icon('jobs'), h('span', {}, h('b', {}, j.title),
        h('small', {}, j.issue_id, j.pick?.label && ' · ' + j.pick.label)),
        chip(({ needs_you: 'Needs you', waiting: 'Checks' })[j.state] || j.state, j.state === 'needs_you' ? 'bad' : ''), icon('right')],
      () => go(j.state === 'needs_you' ? 'waiting' : 'jobs'), 'v-row');
        row.setAttribute('data-key', 'job-' + j.id + '-' + j.state);
        return row;
      }),
      !recent.length && !needs.length && empty('No active jobs', 'Approve an issue to start a worker.'));
    const setup = fleet?.t3Installed && !s.t3.connected && h('div', { class: 'v-setup' }, icon('jobs'),
      h('span', {}, h('b', {}, 'Connect T3 Code'), ' for supervised agents and linked environments.'),
      button('Settings', () => $('#open-settings').click()));
    replace(main, h('div', { class: 'v-page' }, setup,
      h('div', { class: 'v-split' }, h('div', { class: 'v-column' }, issues, workers), h('div', { class: 'v-column' }, hostPanel, !failure && loadChart()))));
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
  return { read, frame, draw, jobHost, hostName, nativeWaiting };
}
