import { createWorkspace, route } from './workspace.js';
const $ = (s, el = document) => el.querySelector(s);
/** Build an element. Strings become text, so nothing from an issue is ever parsed as HTML here. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter((x) => x != null && x !== false));
  return el;
}
/** replaceChildren, but with the same rules for lists and blanks as h(). */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(9).filter((x) => x != null && x !== false && x !== ''));
const ext = (href, ...kids) => h('a', { href, target: '_blank', rel: 'noopener' }, ...kids);
const spin = () => h('span', { class: 'spinner', 'aria-hidden': 'true' });

const TYPE = { bug: 'Bug', security: 'Security', feature: 'New feature', interface: 'Interface', performance: 'Performance', maintenance: 'Maintenance', infrastructure: 'Infrastructure', decision: 'Investigation' };
const CAN = {
  agent: 'Agent can finish it', agent_then_you: 'Agent, then you check', answer_first: 'Needs your answer first',
  you_only: 'Only you can do it', looks_done: 'Looks done already', unsorted: 'Not sorted yet',
};
const SAY = { do: 'Do', maybe: 'Maybe', skip: 'Skip' };
const SEVERITY = { high: 'High', medium: 'Medium', low: 'Low' };
const RISK = {
  live_data: 'changes live records', access_control: 'changes sign-in or permissions', deletes: 'deletes data, keys or services',
  devices: 'affects devices in use', external_messages: 'could message people', pupil_or_staff_data: 'handles personal records',
};
const JOB_GROUPS = [['needs_you', 'Needs you'], ['running', 'Working'], ['waiting', 'Waiting on checks'], ['queued', 'Queued'], ['done', 'Finished'], ['cancelled', 'Cancelled']];

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {
      // A snapshot that no longer fits must not leave an older one to be shown first on every later visit.
      if (k === 'state_cache') try { localStorage.removeItem(k); } catch {}
    }
  },
};

let base = null; // the last state from the server, never edited, so changes can be applied to it
let S = null; // what is shown: base, or a copy of it with a decision the server has not confirmed yet
let stale = false;
let conn = navigator.onLine ? 'connecting' : 'offline';
let failCount = 0;
let lastError = '';
let view = route();
const workspace = createWorkspace({ $, h, fill, call, go, open, ago: (time) => ago(time), toast, refresh: () => triggerPoll(true) });
let current = null;
let lastDetailKey = null;
let panelBehind = false; // the panel still names issues that are no longer ticked
let order = [];
const picked = new Set();
const pendingIds = new Set();
// Unsent messages stay in this tab, outside the persisted server snapshot.
const drafts = new Map();
function keepDraft(id, field, control) {
  const key = field + ':' + id;
  if (drafts.has(key)) control.value = drafts.get(key);
  control.addEventListener('input', () => {
    if (control.value) drafts.set(key, control.value);
    else drafts.delete(key);
  });
}
const saved = store.get('filters', {});
const F = { can: new Set(saved.can), type: new Set(saved.type), repo: new Set(saved.repo), say: new Set(saved.say), group: saved.group ?? 'can', q: '' };
const saveFilters = () => store.set('filters', { can: [...F.can], type: [...F.type], repo: [...F.repo], say: [...F.say], group: F.group });

/* ---------- network & caching ---------- */
const ISSUE_TTL = 5 * 60_000;
const PLAN_INTERVAL = 30_000;
const issueCache = new Map();
let pollPlan = null;
let issueAbort = null;
let planAbort = null;

let activeCalls = 0;
let barTimer = null;
function updateNetBar() {
  const bar = $('#net-bar');
  if (!bar) return;
  const syncing = Boolean(S?.status?.syncing);
  const want = activeCalls > 0 || syncing;
  bar.classList.toggle('is-warn', conn === 'offline' || failCount > 0);
  if (want) {
    if (!bar.classList.contains('active') && !barTimer) {
      barTimer = setTimeout(() => {
        barTimer = null;
        if (activeCalls > 0 || S?.status?.syncing) bar.classList.add('active');
      }, 90);
    }
  } else {
    clearTimeout(barTimer);
    barTimer = null;
    bar.classList.remove('active');
  }
}

const isAbort = (e) => e?.name === 'AbortError' && !e.timedOut;

// A GET fails when nothing arrives for its time limit, so a slow link that is still delivering can finish.
// This caps the whole request, for a server that only ever trickles.
const GET_CAP = 120_000;

/** Like res.json(), but calls onBytes each time part of the body arrives. */
async function readJson(res, onBytes) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    onBytes();
    text += decoder.decode(value, { stream: true });
  }
}

async function call(path, body, opts = {}) {
  const { timeout = body ? 30_000 : 15_000, signal, quiet = false } = opts;
  const ac = new AbortController();
  let timedOut = false;
  const expire = () => { timedOut = true; ac.abort(); };
  const started = performance.now();
  let timer = setTimeout(expire, timeout);
  const onBytes = () => {
    clearTimeout(timer);
    if (!ac.signal.aborted) timer = setTimeout(expire, Math.min(timeout, started + GET_CAP - performance.now()));
  };
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); const err = new DOMException('Aborted', 'AbortError'); throw err; }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  if (!quiet) { activeCalls += 1; updateNetBar(); }
  try {
    const init = body
      ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-triage': '1' }, body: JSON.stringify(body), signal: ac.signal }
      : { signal: ac.signal };
    const res = await fetch(path, init);
    if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
    // Writes, and browsers that cannot stream a body, keep one limit for the whole request.
    const streams = !body && typeof res.body?.getReader === 'function';
    if (streams) onBytes();
    let data;
    try { data = streams ? await readJson(res, onBytes) : await res.json(); } catch {
      throw new Error(res.ok ? 'Invalid response from server' : `Server returned ${res.status}`);
    }
    if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
    return data;
  } catch (e) {
    if (timedOut) {
      const err = new Error('Request timed out — poor connection?');
      err.timedOut = true;
      throw err;
    }
    if (e?.name === 'AbortError') throw e;
    if (!navigator.onLine) throw new Error('You appear to be offline');
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!quiet) { activeCalls = Math.max(0, activeCalls - 1); updateNetBar(); }
  }
}

async function withBusy(btn, busyText, fn, extras = []) {
  if (!btn || btn.dataset.busy === '1') return;
  btn.dataset.busy = '1';
  const prevNodes = [...btn.childNodes];
  const prevDisabled = btn.disabled;
  const extraStates = extras.filter(Boolean).map((el) => [el, el.disabled]);
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.setAttribute('aria-busy', 'true');
  for (const [el] of extraStates) el.disabled = true;
  fill(btn, spin(), busyText);
  try {
    return await fn();
  } finally {
    if (btn.isConnected) {
      delete btn.dataset.busy;
      btn.classList.remove('is-busy');
      btn.removeAttribute('aria-busy');
      btn.disabled = prevDisabled;
      btn.replaceChildren(...prevNodes);
    }
    for (const [el, was] of extraStates) if (el.isConnected) el.disabled = was;
  }
}

const repoName = (r) => r.split('/')[1];
const facet = { can: (i) => i.ai?.achievable ?? 'unsorted', type: (i) => i.ai?.type ?? 'unsorted', repo: (i) => i.repo, say: (i) => i.ai?.suggestion ?? 'unsorted' };

/* Lookups over S, built on first use. A new array or a new length rebuilds them, and so does every draw().
   Code that changes S.jobs or S.issues in place must therefore call draw() before anything reads them again. */
let liveJobs = null;
let repoNames = null;
const forgetLookups = () => { liveJobs = repoNames = null; };
const builtFrom = (lookup, list) => lookup !== null && lookup.list === list && lookup.length === list.length;
/** The first unfinished job of an issue. */
function liveJob(id) {
  if (!builtFrom(liveJobs, S.jobs)) {
    const map = new Map();
    for (const j of S.jobs) if (j.state !== 'done' && j.state !== 'cancelled' && !map.has(j.issue_id)) map.set(j.issue_id, j);
    liveJobs = { list: S.jobs, length: S.jobs.length, map };
  }
  return liveJobs.map.get(id);
}
/** A project's short name, or its full name when another owner has a project called the same. */
function repoLabel(repo) {
  if (!builtFrom(repoNames, S.issues)) {
    const map = new Map();
    for (const r of new Set(S.issues.map((i) => i.repo))) map.set(repoName(r), [...(map.get(repoName(r)) ?? []), r]);
    repoNames = { list: S.issues, length: S.issues.length, map };
  }
  return repoNames.map.get(repoName(repo))?.some((r) => r !== repo) ? repo : repoName(repo);
}

const labels = {
  can: (k) => CAN[k], type: (k) => TYPE[k] ?? 'Not sorted yet', say: (k) => SAY[k] ?? 'Not sorted yet',
  repo: repoLabel,
};
const orders = { can: Object.keys(CAN), type: [...Object.keys(TYPE), 'unsorted'], say: [...Object.keys(SAY), 'unsorted'] };

function inView(which) {
  return S.issues.filter((i) => !liveJob(i.id) && i.later === (which === 'later'));
}
function passes(i, skip) {
  for (const k of ['can', 'type', 'repo', 'say']) if (k !== skip && F[k].size && !F[k].has(facet[k](i))) return false;
  const q = F.q.toLowerCase();
  return !q || `${i.repo}#${i.number} ${i.title} ${i.ai?.summary ?? ''}`.toLowerCase().includes(q);
}
const rank = (i) => ({ do: 0, maybe: 3, skip: 6 }[i.ai?.suggestion] ?? 9) + ({ high: 0, medium: 1, low: 2 }[i.ai?.severity] ?? 2);
const ago = (t) => {
  const d = (Date.now() - new Date(t)) / 60000;
  return d < 1 ? 'just now' : d < 60 ? `${Math.floor(d)} min ago` : d < 1440 ? `${Math.floor(d / 60)} h ago` : `${Math.floor(d / 1440)} d ago`;
};

/* ---------- frame & connection ---------- */
function drawNetBanner() {
  const banner = $('#net-banner');
  if (!banner) return;
  if (conn === 'offline') {
    banner.className = 'net-banner is-warn';
    fill(banner, 'You are offline. Changes need a connection.', h('button', { type: 'button', class: 'plain', onclick: () => triggerPoll(true) }, 'Retry'));
    banner.hidden = false;
  } else if (failCount > 0 && S) {
    banner.className = 'net-banner is-warn';
    fill(banner, `Connection issue${lastError ? `: ${lastError}` : ''}. Retrying automatically.`, h('button', { type: 'button', class: 'plain', onclick: () => triggerPoll(true) }, 'Retry now'));
    banner.hidden = false;
  } else if (stale && S) {
    banner.className = 'net-banner';
    fill(banner, h('span', { class: 'inline-load' }, spin(), 'Showing last saved state while connecting…'));
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function drawFrame() {
  const dot = $('#conn-dot');
  const statusEl = $('#status');
  const refreshBtn = $('#refresh');
  const settingsBtn = $('#open-settings');
  const priorityBtn = $('#open-priority');

  if (!S) {
    workspace.frame(view, [], 0, 0);
    dot.className = `conn-dot ${conn === 'offline' || failCount > 0 ? 'is-offline' : 'is-busy'}`;
    statusEl.textContent = conn === 'offline' ? 'Offline' : failCount > 0 ? `Cannot reach server: ${lastError}` : 'Connecting…';
    statusEl.title = lastError || '';
    refreshBtn.disabled = true;
    settingsBtn.disabled = true;
    priorityBtn.disabled = true;
    drawNetBanner();
    updateNetBar();
    return;
  }

  settingsBtn.disabled = false;
  priorityBtn.disabled = !S.accounts?.length;
  const first = S.settings.accountPriority ?? [];
  priorityBtn.classList.toggle('is-set', first.length > 0);
  priorityBtn.textContent = first.length ? `${first[0].label} first${first.length > 1 ? `, +${first.length - 1}` : ''}` : 'Priority';
  priorityBtn.setAttribute('aria-label', first.length ? `Account priority: ${first.map((p) => p.label).join(', then ')}` : 'Account priority');
  const jobs = S.jobs.filter((j) => !['done', 'cancelled'].includes(j.state));
  workspace.frame(view, jobs, inView('decide').length, inView('later').length);

  const st = S.status;
  const parts = [];
  if (conn === 'offline') parts.push('Offline');
  else if (failCount > 0) parts.push('Reconnecting…');
  else if (stale) parts.push('Syncing…');
  else parts.push(st.sorting ? `Sorting ${st.sorting} issues` : st.syncing ? 'Reading GitHub' : st.lastSync ? `Updated ${ago(st.lastSync)}` : 'Connected');
  if (st.errors.length) parts.push(`${st.errors.length} repo${st.errors.length > 1 ? 's' : ''} could not be read`);
  if (S.settings.paused) parts.push('New agents paused');
  statusEl.textContent = parts.join('. ');
  statusEl.title = [lastError, ...st.errors].filter(Boolean).join('\n');

  dot.className = `conn-dot ${
    conn === 'offline' || failCount > 0 ? 'is-offline'
      : stale ? 'is-stale'
        : st.syncing || st.sorting ? 'is-busy' : ''
  }`;

  if (refreshBtn.dataset.busy !== '1') {
    const infrastructure = ['hosts', 'unhealthy', 'telemetry'].includes(view);
    refreshBtn.disabled = !infrastructure && Boolean(st.syncing);
    refreshBtn.title = infrastructure ? 'Refresh host data' : 'Sync issues with GitHub';
    if (st.syncing && !infrastructure) fill(refreshBtn, spin(), 'Syncing…');
    else refreshBtn.textContent = 'Refresh';
  }
  drawNetBanner();
  updateNetBar();
}

function drawBootSkeleton() {
  const main = $('#main');
  fill(main, h('div', { class: 'v-page', 'aria-label': 'Loading Vector' },
    h('div', { class: 'v-split', 'aria-hidden': 'true' }, [1, 2].map(() =>
      h('div', { class: 'v-section' }, Array.from({ length: 4 }, (_, i) => h('div', { class: 'skeleton-row' },
        h('div', { class: 'skeleton', style: 'width:' + (80 - i*9) + '%' }), h('div', { class: 'skeleton', style: 'width:36%' }))))))));
}

function drawBootError(msg) {
  const retryBtn = h('button', { type: 'button', class: 'primary', onclick: () => withBusy(retryBtn, 'Retrying…', () => triggerPoll(true)) }, 'Try again');
  fill($('#main'), h('div', { class: 'empty' },
    h('h2', { style: 'font-size:18px;color:var(--text)' }, 'Could not reach Vector'),
    h('p', {}, msg || 'Check your connection and try again.'),
    retryBtn));
}

let workView = view === 'telemetry' ? null : view;
function showScreen() {
  const monitoring = view === 'telemetry';
  $('#telemetry').hidden = !monitoring;
  $('#main').hidden = monitoring;
  window.dispatchEvent?.(new Event('vector:screen'));
}
window.addEventListener('hashchange', () => go(route(), false));
window.addEventListener('apm:tab', () => { if (view === 'telemetry') drawFrame(); });
function go(id, push = true) {
  if (push && location.hash !== '#' + id) window.history?.pushState(null, '', '#' + id);
  if (id === view && id !== 'telemetry') return;
  view = id;
  showScreen();
  if (id === 'telemetry') return drawFrame();
  const resume = workView === id;
  workView = id;
  if (!resume) { current = null; lastDetailKey = null; picked.clear(); }
  draw(!resume);
}

function draw(fresh) {
  forgetLookups();
  drawFrame();
  if (!S || view === 'telemetry') return;
  const main = $('#main');
  if (fresh) main.scrollTop = 0;
  if (['overview', 'hosts', 'unhealthy'].includes(view)) {
    leaveDetail();
    return workspace.draw(main, view, S, inView('decide').sort((a, b) => rank(a) - rank(b)));
  }
  if (view === 'jobs' || view === 'waiting') {
    leaveDetail();
    return drawJobs(main, fresh);
  }
  if (fresh || !$('.decide', main)) {
    main.replaceChildren(h('div', { class: `decide${fresh ? ' view-enter' : ''}` },
      h('aside', { class: 'filters', 'aria-label': 'Filters' }),
      h('section', { class: 'list', 'aria-label': 'Issues' }),
      h('article', { class: 'detail', 'aria-live': 'off' }),
      // Narrow screens show the list or the panel, so ticking issues there needs a way across.
      h('div', { class: 'picked-bar', hidden: true }, h('span', {}), h('button', { type: 'button', class: 'primary', onclick: readPicked }, 'Approve, put off or close'))));
    drawDetail();
  }
  if (current && !pendingIds.size && !inView(view).some(i => i.id === current)) {
    current = null;
    drawDetail();
  }
  drawFilters(); drawList();
}

/* ---------- filters ---------- */
function drawFilters() {
  const box = $('.filters');
  if (!box) return;
  const all = inView(view);
  const active = document.activeElement?.closest?.('.filters') ? document.activeElement.id : null;
  const open = $('details', box)?.open ?? innerWidth > 1100;
  const group = (k, title) => {
    const counts = new Map();
    for (const i of all) if (passes(i, k)) counts.set(facet[k](i), (counts.get(facet[k](i)) ?? 0) + 1);
    for (const v of F[k]) if (!counts.has(v)) counts.set(v, 0);
    const keys = [...counts.keys()].sort(orders[k] ? (a, b) => orders[k].indexOf(a) - orders[k].indexOf(b) : (a, b) => labels.repo(a).localeCompare(labels.repo(b)));
    return h('fieldset', {}, h('legend', {}, title), keys.map((v) => h('label', {},
      h('input', { type: 'checkbox', id: `f-${k}-${v}`, checked: F[k].has(v), onchange: (e) => { e.target.checked ? F[k].add(v) : F[k].delete(v); saveFilters(); drawFilters(); drawList(); } }),
      h('span', {}, labels[k](v)), h('span', { class: 'num' }, String(counts.get(v))))));
  };
  const search = $('#q') ?? h('input', { type: 'search', id: 'q', value: F.q, placeholder: 'Title, number or summary', oninput: (e) => { F.q = e.target.value; drawFilters(); drawList(); } });
  const any = ['can', 'type', 'repo', 'say'].some((k) => F[k].size) || F.q;
  const groupBy = h('select', { id: 'group', onchange: (e) => { F.group = e.target.value; saveFilters(); drawList(); } },
    [['can', 'What an agent can do'], ['type', 'Type'], ['repo', 'Project'], ['say', 'Suggestion']].map(([v, t]) => h('option', { value: v, selected: F.group === v }, t)));
  let facets = $('.facets', box);
  if (!facets) {
    facets = h('div', { class: 'facets' });
    box.replaceChildren(h('details', { open }, h('summary', {}, 'Search and filter'), h('div', {},
      h('label', { class: 'field' }, h('span', {}, 'Search'), search),
      h('label', { class: 'field' }, h('span', {}, 'Group by'), groupBy), facets)));
  }
  const clear = any && h('p', { class: 'field' }, h('button', { class: 'plain', type: 'button', onclick: () => {
    for (const k of ['can', 'type', 'repo', 'say']) F[k].clear();
    F.q = ''; search.value = ''; saveFilters(); drawFilters(); drawList(); search.focus();
  } }, 'Clear filters'));
  const groups = [clear, group('can', 'What an agent can do'), group('say', 'Suggestion'), group('type', 'Type'), group('repo', 'Project')].filter(Boolean);
  if (groups.length === facets.children.length && groups.every((g, i) => g.isEqualNode?.(facets.children[i]) &&
    [...g.querySelectorAll('input')].every((input, n) => input.checked === facets.children[i].querySelectorAll('input')[n].checked))) return;
  fill(facets, groups);
  if (active) document.getElementById(active)?.focus();
}

/* ---------- list ---------- */
function drawList() {
  const box = $('.list');
  if (!box) return;
  const rows = inView(view).filter((i) => passes(i));
  const key = facet[F.group];
  const groups = Map.groupBy(rows, key);
  const keys = [...groups.keys()].sort(orders[F.group] ? (a, b) => orders[F.group].indexOf(a) - orders[F.group].indexOf(b) : (a, b) => labels.repo(a).localeCompare(labels.repo(b)));
  order = [];
  if (picked.size) {
    const shown = new Set(rows.map((i) => i.id));
    for (const id of picked) if (!shown.has(id)) { picked.delete(id); panelBehind = true; }
  }
  const kids = keys.flatMap((k) => {
    const list = groups.get(k).sort((a, b) => rank(a) - rank(b) || (a.repo + a.number).localeCompare(b.repo + b.number));
    order.push(...list.map((i) => i.id));
    return [groupHead(`${F.group}:${k}`, headFace(labels[F.group](k), list.length), list.map((i) => i.id)), ...list.map((i) => item(i.id, rowFace(i)))];
  });
  if (!kids.length) kids.push(h('p', { class: 'empty' }, !S.issues.length ? (S.status.syncing ? 'Reading your issues from GitHub.' : ['No synced issues. Add a GitHub project in T3 Code, then refresh. ', h('button', { type: 'button', class: 'plain', onclick: () => $('#open-settings').click() }, 'Open settings')]) : inView(view).length ? 'No issues match these filters.' : view === 'later' ? 'Nothing put off. Issues you mark Later wait here.' : 'Every open issue has a decision. New ones appear here within ten minutes.'));
  place(box, kids);
  const bar = $('.picked-bar');
  bar.hidden = !picked.size;
  $('span', bar).textContent = `${picked.size} selected`;
  // Rows of issues that have gone. Fewer than this can wait: a returning issue takes its old row, brought up to date.
  if (rowOf.size > S.issues.length) {
    const known = new Set(S.issues.map((i) => i.id));
    for (const id of rowOf.keys()) if (!known.has(id)) rowOf.delete(id);
  }
  // Not in the middle of a decision, which would offer the same issues again. It draws the list once more when it ends.
  if (panelBehind && !pendingIds.size) drawDetail();
}

function readPicked() {
  $('.decide').classList.add('reading');
  $('.detail').scrollTop = 0;
  $('.detail .back')?.focus();
}

/* Rows and group headings are kept between draws, so focus, a half-made click and the scroll position survive a poll.
   Everything one shows of its issues comes from its face, worked out afresh on each draw. A row is given its id and its
   face, never an issue, so it cannot show a value that is not compared, or act on an issue from before a refresh. */
const rowOf = new Map();
const headOf = new Map();

/** Make kids the children of box, without touching any that are already in the right order. */
function place(box, kids) {
  const was = box.children;
  if (was.length === kids.length && kids.every((el, n) => el === was[n])) return;
  const top = box.scrollTop;
  const focused = box.contains(document.activeElement) ? document.activeElement : null;
  const keep = new Set(kids);
  for (const el of [...was]) if (!keep.has(el)) el.remove();
  let at = box.firstElementChild;
  for (const el of kids) {
    if (at && el !== at && el === at.nextElementSibling) { at.remove(); at = el; } // it belongs further down, and is put back there
    if (el === at) at = at.nextElementSibling;
    else box.insertBefore(el, at);
  }
  // Moving an element drops its focus.
  if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
  box.scrollTop = top;
}

/** All that a group heading shows. */
const headFace = (name, count) => ({ label: `Select all in ${name}`, name: name ?? '', count: String(count) });
/** All that a row shows of its issue. */
const rowFace = (i) => ({
  label: `Select ${i.title}`,
  title: i.title.replace(/^\[[^\]]+\]\s*/, ''),
  where: `${repoName(i.repo)} #${i.number}`,
  sorted: i.ai && { type: TYPE[i.ai.type], high: i.ai.severity === 'high', say: SAY[i.ai.suggestion], sayClass: `say say-${i.ai.suggestion}` },
});
/** Whether part, a kept row or heading, still shows an older face. Remembers the new one. */
function outdated(part, face) {
  const shown = JSON.stringify(face);
  if (part.shown === shown) return false;
  part.shown = shown;
  return true;
}

function groupHead(key, face, ids) {
  let head = headOf.get(key);
  if (!head) {
    head = { box: h('input', { type: 'checkbox', onchange: (e) => { for (const id of head.ids) e.target.checked ? picked.add(id) : picked.delete(id); drawList(); drawDetail(); } }), name: document.createTextNode(''), count: h('span', { class: 'num' }) };
    head.el = h('div', { class: 'group' }, head.box, head.name, head.count);
    headOf.set(key, head);
  }
  head.ids = ids;
  if (outdated(head, face)) {
    head.box.setAttribute('aria-label', face.label);
    head.name.data = face.name;
    head.count.textContent = face.count;
  }
  const on = ids.filter((id) => picked.has(id)).length;
  head.box.checked = on === ids.length;
  head.box.indeterminate = on > 0 && on < ids.length;
  return head.el;
}

function item(id, face) {
  let row = rowOf.get(id);
  if (!row) {
    row = { box: h('input', { type: 'checkbox', onchange: (e) => { e.target.checked ? picked.add(id) : picked.delete(id); drawList(); drawDetail(); } }),
      button: h('button', { type: 'button', onclick: () => open(id) }) };
    row.el = h('div', { class: 'item', 'data-id': id }, row.box, row.button);
    rowOf.set(id, row);
  }
  if (outdated(row, face)) {
    const { label, title, where, sorted } = face;
    row.box.setAttribute('aria-label', label);
    fill(row.button, h('b', {}, title),
      h('small', {}, h('span', {}, where), sorted && [h('span', {}, sorted.type), sorted.high && h('span', { class: 'warn' }, 'High'), h('span', { class: sorted.sayClass }, sorted.say)]));
  }
  // Read back from the page, so there is no second record of these to fall out of step.
  const pending = pendingIds.has(id);
  if (row.el.classList.contains('is-pending') !== pending) row.el.classList.toggle('is-pending', pending);
  const isCurrent = id === current;
  if (row.el.hasAttribute('aria-current') !== isCurrent) {
    if (isCurrent) row.el.setAttribute('aria-current', 'true'); else row.el.removeAttribute('aria-current');
  }
  if (row.box.checked !== picked.has(id)) row.box.checked = picked.has(id);
  return row.el;
}

function open(id) {
  current = id; picked.clear();
  drawList(); drawDetail();
  // Focus stays on a row that was used, so take it along with J and K. Otherwise Enter would reopen the earlier issue.
  if (document.activeElement?.closest('.list')) $('.item[aria-current] > button')?.focus({ preventScroll: true });
  $('.decide')?.classList.toggle('reading', Boolean(id));
  const detail = $('.detail');
  if (detail) detail.scrollTop = 0;
  $('.item[aria-current]')?.scrollIntoView({ block: 'nearest' });
}
const step = (n) => { const at = order.indexOf(current); const next = order[at < 0 ? 0 : at + n]; if (next) open(next); };

/* ---------- decisions ---------- */
function applyLocalDecision(path, ids, body) {
  if (!S) return;
  const set = new Set(ids);
  // Copies, because S and its records may be the server's own state.
  if (path === '/api/later') {
    S = { ...S, issues: S.issues.map((i) => (set.has(i.id) ? { ...i, later: Boolean(body.later) } : i)) };
  } else if (path === '/api/close') {
    S = { ...S, issues: S.issues.filter((i) => !set.has(i.id)) };
  } else if (path === '/api/approve') {
    S = { ...S, jobs: [...S.jobs] };
    for (const id of ids) {
      const i = S.issues.find((x) => x.id === id);
      if (i && !liveJob(id)) {
        S.jobs.unshift({ id: `pending-${id}`, issue_id: id, state: 'queued', title: i.title, url: i.url, requested: body.pick ?? {}, pick: body.pick ?? null, created_at: Date.now() });
      }
    }
  }
}

const BATCH_LIMIT = 200;

/** Send any number of ids, in batches the server accepts. Returns the ones that failed, each with its error. */
async function sendAll(path, ids, body) {
  const failed = [];
  for (let i = 0; i < ids.length; i += BATCH_LIMIT) {
    const chunk = ids.slice(i, i + BATCH_LIMIT);
    try {
      const out = await call(path, { ids: chunk, ...body });
      failed.push(...out.failed);
    } catch (e) {
      for (const id of chunk) failed.push({ id, error: e.message });
    }
  }
  return failed;
}

async function decide(ids, path, body, done, undo, ui = {}) {
  if (!ids.length) return;
  const at = order.indexOf(ids[0]);
  const run = async () => {
    for (const id of ids) pendingIds.add(id);
    drawList();
    try {
      const failed = await sendAll(path, ids, body);
      const failedSet = new Set(failed.map((f) => f.id));
      const succeeded = ids.filter((id) => !failedSet.has(id));
      const good = succeeded.length;
      for (const id of succeeded) {
        if (path === '/api/approve') drafts.delete('note:' + id);
        if (path === '/api/close') for (const field of ['close', 'reason', 'duplicate']) drafts.delete(field + ':' + id);
      }
      const undoSucceeded = undo && (() => undo(succeeded));
      if (failed.length) toast(`${good ? `${good} ${done}. ` : ''}${failed.length} failed: ${failed[0].error}`, {
        error: true, undo: good > 0 && ui.undoPartial && undoSucceeded,
      });
      else toast(`${ids.length === 1 ? 'Issue' : `${ids.length} issues`} ${done}`, undoSucceeded);
      if (good) {
        const left = order.filter((id) => !succeeded.includes(id));
        picked.clear();
        for (const id of failedSet) picked.add(id);
        current = null;
        applyLocalDecision(path, succeeded, body);
        draw();
        const next = left[Math.min(Math.max(at, 0), left.length - 1)];
        if (ids.length === 1 && next && innerWidth > 760) open(next);
        else { drawDetail(); $('.decide')?.classList.remove('reading'); }
        // Reconcile full server state in the background without blocking navigation.
        void refresh(true).catch(() => {});
      }
    } finally {
      for (const id of ids) pendingIds.delete(id);
      drawList();
    }
  };
  if (ui.btn) return withBusy(ui.btn, ui.busyText ?? 'Working…', run, ui.extras);
  return run();
}

const approve = (ids, pick, note, ui) => decide(ids, '/api/approve', { pick, note }, 'approved', async () => {
  await refresh(true);
  const live = S.jobs.filter((j) => ids.includes(j.issue_id) && j.state === 'queued');
  await Promise.all(live.map((j) => call('/api/job', { id: j.id, action: 'cancel' })));
  await refresh(true);
  toast(live.length === ids.length ? 'Approval withdrawn' : 'Some agents had already started. Stop them in T3.');
}, { busyText: ids.length > 1 ? `Approving ${ids.length}…` : 'Approving…', ...ui });

const later = (ids, on = true, ui) => decide(ids, '/api/later', { later: on }, on ? 'put off' : 'moved back to Decide', async (moved) => {
  const failed = await sendAll('/api/later', moved, { later: !on });
  await refresh(true).catch(() => {}); // the next poll reconciles state if this refresh fails
  if (failed.length) throw new Error(`${moved.length - failed.length} restored. ${failed.length} failed: ${failed[0].id}: ${failed[0].error}`);
}, { busyText: on ? 'Moving…' : 'Restoring…', ...ui, undoPartial: true });

const close = (ids, body, ui) => decide(ids, '/api/close', body, 'closed', async (closed) => {
  const failed = await sendAll('/api/reopen', closed);
  await refresh(true).catch(() => {}); // the next poll catches up, and must not hide what happened here
  if (failed.length) throw new Error(`${closed.length - failed.length} reopened. ${failed.length} failed: ${failed[0].id}: ${failed[0].error}`);
  toast('Reopened');
}, { busyText: ids.length > 1 ? `Closing ${ids.length}…` : 'Closing…', ...ui });

/* ---------- detail ---------- */
let drawing = 0;
/** Give up on whatever the panel was loading, and make any answer already on its way count as old. */
function leaveDetail() {
  drawing += 1;
  pollPlan = null;
  issueAbort?.abort();
  planAbort?.abort();
}

function drawDetail() {
  const box = $('.detail');
  if (!box) return;
  leaveDetail();

  panelBehind = false;

  if (picked.size) {
    const key = `bulk:${picked.size}`;
    const animate = key !== lastDetailKey;
    lastDetailKey = key;
    return drawBulk(box, [...picked], animate);
  }
  const i = S.issues.find((x) => x.id === current);
  if (!i) {
    lastDetailKey = null;
    $('.decide').classList.remove('reading'); // nothing to read, and no way back from here on a narrow screen
    return box.replaceChildren(h('p', { class: 'empty' }, 'Choose an issue. Then: ', h('b', {}, 'J'), ' and ', h('b', {}, 'K'), ' move, ', h('b', {}, 'A'), ' approves, ', h('b', {}, 'L'), ' puts off, ', h('b', {}, 'X'), ' closes. Tick several to decide them together.'));
  }
  const animate = lastDetailKey !== i.id;
  lastDetailKey = i.id;
  const wrap = h('div', { class: animate ? 'detail-enter' : null },
    h('button', { class: 'back', type: 'button', onclick: () => open(null) }, 'Back to list'),
    h('h2', {}, i.title),
    h('p', { class: 'meta' }, ext(i.url, `${repoName(i.repo)} #${i.number}`), h('span', {}, `Opened ${ago(i.createdAt)}`), i.prs.map((p) => ext(p.url, `PR #${p.number} ${p.state.toLowerCase()}`))),
    classification(i),
    approvePanel(i), closePanel([i.id], i),
    h('section', { class: 'section', id: 'original' }, h('h3', {}, 'Original issue'), [92, 78, 86, 62, 40].map((w) => h('div', { class: 'skeleton', style: `width:${w}%` }))));
  box.replaceChildren(wrap);
  void loadOriginal(i, drawing);
}

function classification(i) {
  const a = i.ai;
  const fact = (t, ...d) => [h('dt', {}, t), h('dd', {}, ...d)];
  return h('div', { id: 'classification' },
    a ? [h('p', { class: 'lede' }, a.summary), h('dl', { class: 'facts' },
      fact('Suggestion', h('b', {}, SAY[a.suggestion]), `. ${a.suggestion_why}`),
      fact('Agent', h('b', {}, CAN[a.achievable]), `. ${a.achievable_why}`),
      a.needs_from_owner && fact('Needs from you', a.needs_from_owner),
      a.risks.length > 0 && fact('Take care', h('span', { class: 'warn' }, `This ${a.risks.map((r) => RISK[r]).join(', ')}.`)),
      a.duplicate_of && fact('Same as', ext(i.url.replace(/\d+$/, a.duplicate_of), `#${a.duplicate_of} ${S.issues.find((x) => x.repo === i.repo && x.number === a.duplicate_of)?.title ?? ''}`)),
      fact('Type', `${TYPE[a.type]}, ${SEVERITY[a.severity].toLowerCase()} severity, difficulty ${a.c} of 10`))].flat()
      : h('p', { class: 'lede muted' }, i.aiError ? `Could not sort this one: ${i.aiError}. Refresh to try again.` : 'Not sorted yet. The original is below.'));
}

function approvePanel(i) {
  const machine = h('select', { id: 'machine', disabled: true, class: 'is-loading' }, h('option', {}, 'Checking machines…'));
  const model = h('select', { id: 'model', disabled: true, class: 'is-loading' }, h('option', {}, 'Choosing model…'));
  const effort = h('select', { id: 'effort', disabled: true, class: 'is-loading' });
  const why = h('p', { class: 'small muted', id: 'why' }, h('span', { class: 'inline-load' }, spin(), 'Checking machines and quotas…'));
  const note = h('textarea', { id: 'note', placeholder: i.ai?.achievable === 'answer_first' ? 'Answer the question above' : 'Anything the agent should know (optional)' });
  keepDraft(i.id, 'note', note);
  const approveBtn = h('button', { type: 'button', class: 'primary', id: 'do-approve' }, 'Approve, build and deploy');
  const laterBtn = h('button', { type: 'button', id: 'do-later' }, view === 'later' ? 'Back to Issues' : 'Later');
  const closeBtn = h('button', { type: 'button', id: 'do-close', 'aria-expanded': 'false', 'aria-controls': 'close', onclick: toggleClose }, 'Close issue');

  const mine = drawing;
  let plan = null;
  let env = null;
  let fixed = null;
  let ask = 0;
  let checked = 0;
  const status = h('span', { class: 'muted' });
  const recalc = h('button', { type: 'button', class: 'plain', onclick: () => void load(true) }, 'Recalculate');
  const reset = h('button', { type: 'button', class: 'plain', onclick: () => {
    env = fixed = null;
    void load();
  } }, 'Use the suggestions');
  const controls = [machine, model, effort];
  const editing = () => controls.includes(document.activeElement) &&
    (!CSS.supports('selector(:open)') || document.activeElement.matches(':open, :focus-visible'));
  const best = () => plan?.choice?.ranked[0] ?? null;
  const find = () => { const [acc, m] = model.value.split('|'); const account = plan.models.find((x) => x.id === acc); return { account, m, spec: account?.models.find((x) => x.id === m) }; };
  const fillEffort = (want) => {
    const e = find().spec?.effort;
    effort.replaceChildren(...(e?.values ?? []).map((v) => h('option', { value: v, selected: v === (want ?? e.default) }, v)));
    effort.disabled = !e;
  };
  const explain = () => {
    const m = plan.machines.find((x) => x.id === plan.choice.env);
    const { account } = find();
    fill(why, `${m.label} ${env ? 'is your choice' : 'was picked'}: ${m.reasons.join(', ')}. `,
      account ? `${account.label} has ${account.weeklyUsedPct == null ? 'unknown usage' : `used ${Math.round(account.weeklyUsedPct)}% of its week`}. ` : '',
      fixed ? 'The model is your choice. ' : best()?.priority != null ? `You put this account first, and your routing guide picks this model on it for difficulty ${S.issues.find((x) => x.id === i.id)?.ai?.c ?? 6} of 10. ` : `Your routing guide suggests this model for difficulty ${S.issues.find((x) => x.id === i.id)?.ai?.c ?? 6} of 10. `,
      !fixed && plan.choice.weaker && 'Stronger models are out of quota, so it may struggle. ',
      env && reset);
  };

  function applyPlan(p) {
    plan = p;
    machine.classList.remove('is-loading');
    model.classList.remove('is-loading');
    effort.classList.remove('is-loading');
    const suggested = p.machines.find(m => m.id === p.choice?.env);
    machine.replaceChildren(
      h('option', { value: '', selected: !env }, !env && suggested ? `Automatic (currently ${suggested.label})` : 'Automatic'),
      ...p.machines.map((m, n) => h('option', { value: m.id, disabled: !m.ok, selected: m.id === env }, m.ok ? `${m.label}${n === 0 ? ' (suggested)' : ''}` : `${m.label}, ${m.reasons[0]}`)));
    if (env && !p.machines.some(m => m.id === env)) {
      machine.prepend(h('option', { disabled: true, selected: true }, 'Selected machine unavailable'));
    }
    machine.disabled = !env && !p.machines.some((m) => m.ok);
    const unavailable = (message) => {
      model.disabled = effort.disabled = true;
      fill(model, h('option', {}, 'Unavailable'));
      fill(effort);
      fill(why, message, ' ', env && reset);
    };
    if (!p.choice) return unavailable(p.error);
    model.replaceChildren(...p.models.map((a) => h('optgroup', { label: `${a.label}${a.weeklyUsedPct == null ? ', usage unknown' : `, ${Math.round(a.weeklyUsedPct)}% of week used`}` }, a.models.map((x) => h('option', { value: `${a.id}|${x.id}` }, x.name)))));
    const selection = fixed ?? best();
    if (!selection) {
      model.prepend(h('option', { value: '', disabled: true, selected: true }, 'Choose a model'));
      model.disabled = false;
      effort.disabled = true;
      fill(effort);
      return fill(why, 'Every suggested account is out of quota. Pick one yourself. ', env && reset);
    }
    model.value = `${selection.account}|${selection.model}`;
    if (!model.value) return unavailable('The selected model is unavailable.');
    fillEffort(selection.effort);
    if (fixed?.effort && fixed.effort !== effort.value) return unavailable('The selected effort is unavailable.');
    model.disabled = false;
    explain();
  }

  async function load(manual = false, background = false) {
    const turn = ++ask;
    planAbort?.abort();
    planAbort = new AbortController();
    recalc.disabled = true;
    status.className = 'muted';
    status.textContent = 'Checking suggestions…';
    if (!background) {
      for (const el of controls) {
        el.disabled = true;
        el.classList.add('is-loading');
      }
      fill(why, spin(), ' Checking machines and quotas…');
    }
    try {
      const query = new URLSearchParams({ id: i.id });
      if (env) query.set('env', env);
      const p = await call(manual ? '/api/plan' : `/api/plan?${query}`, manual ? { id: i.id, env } : null,
        { signal: planAbort.signal, quiet: background, timeout: manual ? 60_000 : 15_000 });
      if (mine !== drawing || turn !== ask || !machine.isConnected) return;
      if (background && (editing() || approveBtn.disabled || (env && query.get('env') !== env))) {
        status.textContent = 'Updates paused';
        return;
      }
      applyPlan(p);
      checked = Date.now();
      status.className = 'plan-live';
      status.textContent = `Live · checked ${new Date(checked).toLocaleTimeString()}`;
    } catch (e) {
      if (isAbort(e) || mine !== drawing || turn !== ask) return;
      status.className = 'warn';
      status.textContent = background && plan ? 'Out of date · retrying' : 'Update failed · retrying';
      checked = Date.now();
      if (!background) {
        for (const el of controls) el.classList.remove('is-loading');
        fill(why, e.message, ' ', env && reset);
      }
    } finally {
      if (turn === ask) recalc.disabled = false;
    }
  }

  pollPlan = (now = false) => {
    if (now) checked = 0;
    if (recalc.disabled || !machine.isConnected || document.hidden) return;
    if (!navigator.onLine || failCount) {
      status.className = 'warn';
      status.textContent = 'Out of date · reconnecting';
      checked = 0;
    } else if (Date.now() - checked >= PLAN_INTERVAL && !approveBtn.disabled) {
      if (editing()) {
        status.className = 'muted';
        status.textContent = 'Updates paused while editing';
      } else void load(false, true);
    }
  };
  machine.addEventListener('change', () => { env = machine.value || null; fixed = null; void load(); });
  function fixModel() {
    const { account, m } = find();
    env = plan.choice.env;
    machine.value = env;
    fixed = { account: account.id, model: m, effort: effort.disabled ? null : effort.value };
    explain();
  }
  model.addEventListener('change', () => { fillEffort(); fixModel(); });
  effort.addEventListener('change', fixModel);
  void load();

  const submit = () => {
    if (model.disabled) return toast(recalc.disabled ? 'Still choosing a machine and model' : why.textContent);
    if (!model.value) return toast('Choose a model first');
    const pick = env ? { env, ...fixed } : null;
    void approve([i.id], pick, note.value, { btn: approveBtn, extras: [laterBtn, closeBtn, note, machine, model, effort] });
  };
  approveBtn.addEventListener('click', submit);
  laterBtn.addEventListener('click', () => void later([i.id], view !== 'later', { btn: laterBtn, extras: [approveBtn, closeBtn] }));

  return h('section', { class: 'panel', id: 'approve' },
    h('div', { class: 'row small plan-status' }, status, recalc),
    h('label', { class: 'field' }, h('span', {}, 'Machine'), machine),
    h('div', { class: 'fields' }, h('label', { class: 'field' }, h('span', {}, 'Model'), model), h('label', { class: 'field' }, h('span', {}, 'Effort'), effort)), why,
    h('label', { class: 'field' }, h('span', {}, 'Note for the agent'), note),
    h('div', { class: 'row' }, approveBtn, laterBtn, closeBtn));
}

function toggleClose() {
  const p = $('#close');
  if (!p) return;
  p.hidden = !p.hidden;
  $('#do-close')?.setAttribute('aria-expanded', String(!p.hidden));
  if (!p.hidden) {
    p.dataset.opened = 'yes';
    p.classList.remove('reveal');
    void p.offsetWidth;
    p.classList.add('reveal');
    $('input:checked', p)?.focus();
  }
}

/** What a panel for several issues may act on: those it names that are ticked now. */
const stillTicked = (ids) => ids.filter((id) => picked.has(id));

function closePanel(ids, i) {
  const start = (i && drafts.get('reason:' + i.id)) || (i?.ai?.duplicate_of ? 'duplicate' : i?.ai?.achievable === 'looks_done' ? 'completed' : 'not_planned');
  const dup = h('input', { type: 'number', min: '1', value: String(i?.ai?.duplicate_of ?? ''), inputmode: 'numeric' });
  const dupField = h('label', { class: 'field', hidden: start !== 'duplicate' }, h('span', {}, 'Number of the issue it repeats'), dup);
  const comment = h('textarea', { placeholder: 'Posted on the issue (optional)' });
  if (i) {
    keepDraft(i.id, 'close', comment);
    keepDraft(i.id, 'duplicate', dup);
  }
  const submitBtn = h('button', { type: 'submit' }, ids.length > 1 ? `Close ${ids.length} issues` : 'Close issue');
  const options = [['not_planned', 'Not doing it'], ['completed', 'Already done'], ...(i ? [['duplicate', 'Duplicate']] : [])];
  const panel = h('form', { class: 'panel', id: 'close', hidden: Boolean(i), style: 'margin-top:12px', onsubmit: (e) => {
    e.preventDefault();
    const reason = $('input:checked', panel).value;
    void close(i ? ids : stillTicked(ids), { reason, comment: comment.value, ...(reason === 'duplicate' ? { duplicateOf: Number(dup.value) || null } : {}) }, { btn: submitBtn, extras: [comment, dup] });
  } }, h('h3', {}, ids.length > 1 ? `Close ${ids.length} issues on GitHub` : 'Close on GitHub'),
  h('fieldset', { class: 'choices', 'aria-label': 'Reason', onchange: (e) => {
    dupField.hidden = e.target.value !== 'duplicate';
    if (i) drafts.set('reason:' + i.id, e.target.value);
  } }, options.map(([v, t]) => h('label', {}, h('input', { type: 'radio', name: 'reason', value: v, checked: v === start }), t))),
  dupField, h('label', { class: 'field' }, h('span', {}, 'Comment'), comment), h('div', { class: 'row' }, submitBtn));
  return panel;
}

async function loadOriginal(i, token, force = false) {
  const html = (s) => { const d = h('div', { class: 'md' }); d.innerHTML = s; d.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; }); return d; }; // sanitised by GitHub; scripts blocked by CSP
  const cached = !force && issueCache.get(i.id);
  let d;
  if (cached && cached.updatedAt === i.updatedAt && Date.now() - cached.at < ISSUE_TTL) {
    d = cached.data;
  } else {
    issueAbort?.abort();
    issueAbort = new AbortController();
    if (force && $('#original')) {
      fill($('#original'), h('h3', {}, 'Original issue'), [92, 78, 86, 62, 40].map((w) => h('div', { class: 'skeleton', style: `width:${w}%` })));
    }
    try {
      d = await call(`/api/issue?id=${encodeURIComponent(i.id)}`, null, { timeout: 20_000, signal: issueAbort.signal });
      issueCache.set(i.id, { data: d, at: Date.now(), updatedAt: i.updatedAt });
    } catch (e) {
      if (isAbort(e) || token !== drawing) return;
      const retryBtn = h('button', { type: 'button', onclick: () => void loadOriginal(i, token, true) }, 'Retry');
      fill($('#original'), h('h3', {}, 'Original issue'), h('div', { class: 'retry-row' }, h('p', { class: 'warn' }, `Could not load it from GitHub: ${e.message}`), retryBtn));
      return;
    }
  }
  if (token !== drawing) return;
  const box = h('textarea', { id: 'comment', 'aria-label': 'Add a comment', placeholder: 'Write a comment on GitHub…' });
  keepDraft(i.id, 'comment', box);
  const send = h('button', { type: 'button', onclick: () => withBusy(send, 'Posting…', async () => {
    try {
      await call('/api/comment', { id: i.id, body: box.value });
      if (drafts.get('comment:' + i.id) === box.value) drafts.delete('comment:' + i.id);
      issueCache.delete(i.id);
      toast('Comment posted');
      if (token === drawing) { box.value = ''; await loadOriginal(i, token, true); }
    } catch (e) { toast(e.message, { error: true }); }
  }, [box]) }, 'Post comment');
  $('#thread')?.remove();
  fill($('#original'), h('h3', {}, 'Original issue'), d.state === 'CLOSED' && h('p', { class: 'warn' }, 'This was closed on GitHub since the last refresh.'), html(d.bodyHTML || '<p>No description.</p>'));
  $('#original').after(h('section', { class: 'section', id: 'thread' }, h('h3', {}, d.commentCount ? `Comments (${d.commentCount})` : 'Comments'),
    d.commentCount > d.comments.length && h('p', { class: 'small muted' }, `Showing the latest ${d.comments.length}.`),
    d.comments.map((c) => h('div', { class: 'comment' }, h('p', {}, `${c.author}, `, ext(c.url, ago(c.at))), html(c.html))),
    h('div', { style: 'display:grid;gap:10px;margin-top:14px;justify-items:start' }, box, send)));
}

function drawBulk(box, ids, animate) {
  const list = ids.map((id) => S.issues.find((i) => i.id === id)).filter(Boolean);
  const ask = list.filter((i) => i.ai?.achievable === 'answer_first').length;
  const care = list.filter((i) => i.ai?.risks.length).length;
  const approveBtn = h('button', { class: 'primary', type: 'button' }, `Approve ${ids.length}, build and deploy`);
  const laterBtn = h('button', { type: 'button' }, view === 'later' ? 'Back to Issues' : 'Later');
  approveBtn.addEventListener('click', () => void approve(stillTicked(ids), null, '', { btn: approveBtn, extras: [laterBtn] }));
  laterBtn.addEventListener('click', () => void later(stillTicked(ids), view !== 'later', { btn: laterBtn, extras: [approveBtn] }));
  // The number ticked can change while the owner is typing here.
  const closing = closePanel(ids);
  const old = $('.bulk #close', box);
  const typing = old && document.activeElement === $('textarea', old);
  if (old) {
    $('textarea', closing).value = $('textarea', old).value;
    $(`input[value=${$('input:checked', old).value}]`, closing).checked = true;
  }

  const wrap = h('div', { class: `bulk${animate ? ' detail-enter' : ''}` },
    h('h2', {}, `${ids.length} selected`),
    h('p', { class: 'meta' }, h('button', { class: 'back', type: 'button', onclick: () => $('.decide').classList.remove('reading') }, 'Back to list'),
      h('button', { class: 'plain', type: 'button', onclick: () => { picked.clear(); drawList(); drawDetail(); } }, 'Clear selection')),
    h('section', { class: 'panel' },
      h('p', {}, `Each gets the best machine and model available when it starts. ${S.settings.manager === 'orchestrator' ? 'Vector starts workers as space opens up. Neon supervises each one. ' : ''}Up to ${S.settings.maxRunning} run at once, with ${S.settings.maxPerRepo} per project.`),
      ask > 0 && h('p', { class: 'warn' }, `${ask} of these ask${ask === 1 ? 's' : ''} you a question first. Approved here, the agent picks the cautious option.`),
      care > 0 && h('p', { class: 'warn' }, `${care} of these carr${care === 1 ? 'ies' : 'y'} a risk, such as live data or permissions.`),
      h('div', { class: 'row' }, approveBtn, laterBtn)),
    closing,
    h('section', { class: 'section' }, h('h3', {}, 'Selected'), list.map((i) => h('p', { class: 'comment' }, i.title, h('br'), h('span', { class: 'muted small' }, `${repoName(i.repo)} #${i.number}${i.ai ? `. ${CAN[i.ai.achievable]}. Suggestion: ${SAY[i.ai.suggestion].toLowerCase()}` : ''}`)))));
  box.replaceChildren(wrap);
  if (typing) $('textarea', closing).focus();
}

/* ---------- agents ---------- */
const HISTORY = 50;
const replies = new Map();
const question = j => JSON.stringify([j.thread_id, j.run_id, j.detail]);
function drawJobs(main, fresh) {
  const questions = new Map(S.jobs.filter(j => j.state === 'needs_you').map(j => [j.id, question(j)]));
  for (const [id, draft] of replies) if (questions.get(id) !== draft.question) replies.delete(id);
  const existing = $('.jobs', main);
  const byId = new Map([...main.querySelectorAll('.job')].map(row => [row.dataset.job, row]));
  const waiting = view === 'waiting';
  const native = waiting ? workspace.nativeWaiting(S.jobs) : [];
  const box = h('div', { class: `jobs${fresh ? ' view-enter' : ''}` }, waiting ? native : runPanel());
  if (waiting && !native.length && !S.jobs.some((j) => j.state === 'needs_you')) {
    box.append(h('p', { class: 'empty' }, 'No agents are waiting for you.'));
  }
  for (const [st, name] of JOB_GROUPS) {
    if (waiting && st !== 'needs_you') continue;
    const list = S.jobs.filter((j) => (j.state === 'starting' ? 'running' : j.state) === st).sort((a, b) => (b.ended_at ?? 0) - (a.ended_at ?? 0));
    if (!list.length) continue;
    // Only history is cut short. Anything unfinished may need the owner.
    const shown = ['done', 'cancelled'].includes(st) ? list.slice(0, HISTORY) : list;
    box.append(h('h2', {}, `${name} (${list.length})`));
    if (shown.length < list.length) box.append(h('p', { class: 'small muted' }, `Showing the latest ${HISTORY}.`));
    for (const j of shown) {
      const old = byId.get(String(j.id));
      const host = workspace.hostName(j);
      const signature = JSON.stringify([j, host?.name, host?.id, placement(j.pick), placement(j.requested)]);
      const slot = h('div', {});
      if (old?.signature === signature) {
        slot.keep = old;
        const time = $('.job-time', old);
        const label = ago(j.ended_at ?? j.started_at ?? j.created_at);
        if (time && time.textContent !== label) time.textContent = label;
        box.append(slot);
      } else {
        const row = job(j);
        row.dataset.job = String(j.id);
        row.signature = signature;
        box.append(row);
      }
    }
  }
  if (!waiting && !S.jobs.length) box.append(h('p', { class: 'empty' }, 'No agents yet. Approve an issue and its thread appears here, with a link into T3.'));
  if (existing) {
    const oldReport = $('.run details', existing);
    const report = $('.run details', box);
    if (oldReport && report && oldReport.dataset.run === report.dataset.run) report.open = oldReport.open;
    place(existing, [...box.children].map(el => el.keep || el));
  } else main.replaceChildren(box);
}

function runPanel() {
  const r = S.run;
  if (!r) return null;
  const words = { active: 'Run in progress', stopped: 'Run stopped', done: 'Last run finished' };
  const left = S.jobs.filter((j) => j.run_id === r.id && !['done', 'cancelled'].includes(j.state)).length;
  const resumeBtn = r.state === 'stopped' && h('button', { type: 'button', class: 'primary', onclick: () => withBusy(resumeBtn, 'Starting…', async () => {
    try { await call('/api/run/resume', {}); await refresh(true); } catch (e) { toast(e.message, { error: true }); }
  }) }, 'Start a new orchestrator');
  return h('section', { class: 'panel run' },
    h('div', { class: 'row' }, h('h2', {}, words[r.state]), h('span', { class: 'muted' }, `${left} left`), r.link && ext(r.link, 'Open orchestrator'), resumeBtn),
    r.note && h('p', { class: r.state === 'stopped' || r.note.includes('asked') ? 'warn' : 'muted' }, r.note),
    r.report && h('details', { 'data-run': r.id, open: r.state === 'done' }, h('summary', {}, `Rundown, ${ago(r.report_at)}`), h('div', { class: 'report' }, linkify(r.report))));
}
/** Plain text with working links; the report is written by an agent, so it is never treated as HTML. */
const linkify = (text) => text.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 $2').split(/(https?:\/\/[^\s)>\]]+)/).map((s, i) => (i % 2 ? ext(s, s.replace('https://github.com/', '')) : s));

function placement(pick) {
  if (!pick?.env) return 'Automatic';
  const label = pick.label ?? S.machines.find(m => m.id === pick.env)?.label ?? pick.env;
  return [label, pick.model ?? 'automatic model', pick.effort].filter(Boolean).join(' · ');
}

/** Shown only when the worker is somewhere other than where Vector suggested. */
function moved(j) {
  if (!j.thread_id || !j.suggested || !j.pick?.env || j.suggested.env === j.pick.env) return null;
  return h('p', { class: 'small moved' }, `Machine changed · suggested ${j.suggested.label}, sent to ${j.pick.label ?? j.pick.env}. `,
    j.override_reason ? `Reason: ${j.override_reason}` : 'No reason given.');
}

function job(j) {
  const rowButtons = [];
  const act = (btn, busyText, action, message, extras = []) => withBusy(btn, busyText, async () => {
    try {
      await call('/api/job', { id: j.id, action, message });
      if (replies.get(j.id)?.question === question(j)) replies.delete(j.id);
      await refresh(true);
    } catch (e) { toast(e.message, { error: true }); }
  }, extras);
  const [repo, n] = j.issue_id.split('#');
  const reply = h('input', { name: `r${j.id}`, 'aria-label': 'Reply to the agent', 'aria-describedby': 'reply-help-' + j.id,
    placeholder: j.run_id ? 'Answer' : 'Reply', value: replies.get(j.id)?.text ?? '' });
  reply.addEventListener('input', () => {
    if (reply.value) replies.set(j.id, { question: question(j), text: reply.value });
    else replies.delete(j.id);
  });
  const at = j.ended_at ?? j.started_at ?? j.created_at;

  const retryBtn = j.state === 'needs_you' && !j.thread_id && !j.run_id && h('button', { type: 'button', onclick: () => act(retryBtn, 'Retrying…', 'retry', '', rowButtons) }, 'Try again');
  const cancelBtn = (['queued', 'needs_you'].includes(j.state) || (j.run_id && ['running', 'waiting'].includes(j.state))) && h('button', { type: 'button', onclick: () => act(cancelBtn, j.state === 'needs_you' ? 'Moving…' : 'Withdrawing…', 'cancel', '', rowButtons) }, j.state === 'needs_you' ? 'Back to Issues' : 'Withdraw');
  const sendBtn = h('button', { type: 'submit' }, j.run_id ? 'Send answer' : 'Send to agent');
  if (retryBtn) rowButtons.push(retryBtn);
  if (cancelBtn) rowButtons.push(cancelBtn);

  return h('div', { class: 'job' },
    h('div', {}, h('b', {}, j.title), h('p', { class: 'small muted' }, ext(j.url, `${repoName(repo)} #${n}`), ' · ', h('span', { class: 'job-time' }, ago(at))),
      h('p', { class: 'small muted' }, 'Requested · ', j.requested ? placement(j.requested) : 'Not recorded'),
      h('p', { class: 'small muted' }, 'Actual · ', j.thread_id ? placement(j.pick) : 'No confirmed worker'),
      moved(j),
      (j.detail || j.state === 'starting') && h('p', { class: j.state === 'needs_you' ? 'warn' : 'muted' }, j.detail ?? 'Starting its thread')),
    h('div', { class: 'row' }, workspace.jobHost(j), j.link && ext(j.link, 'Open thread'), retryBtn, cancelBtn),
    j.state === 'needs_you' && (j.thread_id || j.run_id) && h('form', { onsubmit: (e) => { e.preventDefault(); void act(sendBtn, 'Sending…', 'send', reply.value, [reply, ...rowButtons]); } }, reply, sendBtn,
      h('small', { class: 'muted', id: 'reply-help-' + j.id },
        j.run_id ? 'Send a blank answer to accept the recommendation.' : 'Send a blank reply to tell the agent to carry on.')));
}

/* ---------- shared ---------- */
let toastTimer;
let toastSeq = 0;
function toast(msg, opt) {
  const undo = typeof opt === 'function' ? opt : opt?.undo;
  const error = typeof opt === 'object' && Boolean(opt?.error);
  const t = $('#toast');
  const seq = ++toastSeq;
  clearTimeout(toastTimer);
  t.classList.toggle('is-error', error);
  const undoBtn = undo && h('button', { class: 'plain', type: 'button', onclick: () => withBusy(undoBtn, 'Undoing…', async () => {
    clearTimeout(toastTimer);
    try { await undo(); if (toastSeq === seq) t.hidden = true; } catch (e) { toast(e.message, { error: true }); }
  }) }, 'Undo');
  fill(t, msg, undoBtn || '');
  t.hidden = false;
  t.style.animation = 'none';
  void t.offsetWidth;
  t.style.animation = '';
  toastTimer = setTimeout(() => { if (toastSeq === seq) t.hidden = true; }, 9000);
}

function grokPanel() {
  const g = S.grok;
  const key = h('p', { class: 'small' });
  const showBtn = h('button', { type: 'button', onclick: () => withBusy(showBtn, 'Loading…', async () => {
    try { const k = await call('/api/grok'); fill(key, 'Header: ', h('code', { style: 'overflow-wrap:anywhere' }, `Authorization: Bearer ${k.key}`)); } catch (e) { toast(e.message, { error: true }); }
  }) }, 'Show key');
  const testBtn = g.enabled && h('button', { type: 'button', onclick: () => withBusy(testBtn, 'Sending…', async () => {
    try { await call('/api/grok/test', {}); toast('Test message sent'); } catch (err) { toast(err.message, { error: true }); }
  }) }, 'Send a test');
  return h('section', { class: 'machines' }, h('h3', {}, 'Grok bot'),
    h('p', { class: g.error ? 'small warn' : 'small muted' }, !g.enabled ? 'Set GROK_WEBHOOK and GROK_TOKEN_FILE in .env to receive alerts.' : g.error ? `Messages are not getting through: ${g.error}. They will be sent again.` : 'Host alerts, agent questions and run summaries are enabled.'),
    h('p', { class: 'small' }, 'MCP endpoint ', h('code', {}, (g.publicUrl || location.origin) + '/mcp')),
    h('p', { class: 'small muted' }, 'Use HTTPS for remote clients. The key can read issues and telemetry and relay replies to agents. Keep it private.'),
    key, h('div', { class: 'row' }, showBtn, testBtn));
}

function machinesPanel(d) {
  const local = ['127.0.0.1', 'localhost'].includes(location.hostname);
  const line = (m) => h('li', {}, h('b', {}, m.label), h('span', { class: m.reachable ? 'muted' : 'warn' },
    m.reachable ? ` ${m.projects} project${m.projects === 1 ? '' : 's'}${m.running == null ? '' : `, ${m.running} running`}${m.load?.memoryAvailableGb == null ? '' : `, ${Math.round(m.load.memoryAvailableGb)} GB memory free`}, ${m.room.room ? `room for ${m.room.ceiling - m.room.running} more` : `starting nothing new: ${m.room.why}`}` : ` ${m.error ?? 'not answering'}`));
  const days = Math.ceil((S.t3.expiresAt - Date.now()) / 864e5);
  const paste = h('input', { type: 'url', placeholder: 'http://127.0.0.1:4191/t3/callback?...' });
  const act = (btn, busyText, path, body, msg, extras = []) => withBusy(btn, busyText, async () => {
    try { await call(path, body); d.close(); toast(msg); await refresh(true); } catch (e) { toast(e.message, { error: true }); }
  }, extras);
  const discBtn = h('button', { type: 'button', onclick: () => act(discBtn, 'Disconnecting…', '/api/t3/disconnect', {}, 'Disconnected') }, 'Disconnect');
  const finishBtn = h('button', { type: 'submit' }, 'Finish connecting');
  return h('section', { class: 'machines' }, h('h3', {}, 'Machines'), h('ul', {}, S.machines.map(line)),
    S.t3.connected
      ? h('div', { class: 'row' }, h('span', { class: 'small muted' }, !Number.isFinite(days) ? 'Connected to T3.' : `Connected to T3 for ${days} more day${days === 1 ? '' : 's'}.`), discBtn)
      : [h('p', { class: 'small muted' }, 'Connect to T3 to send supervisor messages safely and run approved issues on other linked machines.'),
        h('p', {}, h('a', { href: '/t3/connect', target: local ? null : '_blank', rel: 'noopener' }, 'Connect to T3')),
        !local && h('form', { onsubmit: (e) => { e.preventDefault(); void act(finishBtn, 'Connecting…', '/api/t3/finish', { url: paste.value }, 'Connected. Reading your other machines.', [paste]); } },
          h('label', { class: 'field' }, h('span', {}, 'After approving, the page will not load. Paste its address here'), paste), finishBtn)]);
}

const refreshBtn = $('#refresh');
refreshBtn.addEventListener('click', () => withBusy(refreshBtn, 'Syncing…', async () => {
  if (['hosts', 'unhealthy', 'telemetry'].includes(view)) {
    window.dispatchEvent?.(new Event('vector:refresh'));
    await workspace.read(); draw(false); return;
  }
  try { await call('/api/sync', {}); await refresh(true); } catch (e) { toast(e.message, { error: true }); }
}));

$('#open-settings').addEventListener('click', () => {
  if (!S) return;
  const d = $('#settings');
  const s = S.settings;
  const num = (id, label, v, auto) => h('label', { class: 'field' }, h('span', {}, label), h('input', { id, type: 'number', min: '1', max: '50', value: String(v ?? ''), required: !auto, placeholder: auto ?? '' }));
  const limitOf = (m) => { const v = $(`#s-m-${m.id}`).value; return [m.id, v ? Number(v) : null]; };
  const paused = h('input', { type: 'checkbox', checked: s.paused });
  const saveBtn = h('button', { class: 'primary', type: 'submit' }, 'Save');
  const cancelBtn = h('button', { type: 'button', onclick: () => d.close() }, 'Cancel');
  fill(d, h('form', { onsubmit: (e) => {
    e.preventDefault();
    void withBusy(saveBtn, 'Saving…', async () => {
      try {
        await call('/api/settings', { manager: $('#s-manager').value, maxRunning: Number($('#s-max').value), maxPerRepo: Number($('#s-repo').value), paused: paused.checked, machineLimits: { ...s.machineLimits, ...Object.fromEntries(S.machines.map(limitOf)) } });
        d.close();
        toast('Settings saved');
        await refresh(true);
      } catch (err) { toast(err.message, { error: true }); }
    }, [cancelBtn]);
  } }, h('h2', { style: 'font-size:18px' }, 'Settings'),
  h('label', { class: 'field' }, h('span', {}, 'Approved issues are run by'), h('select', { id: 's-manager' }, h('option', { value: 'orchestrator', selected: s.manager === 'orchestrator' }, 'Neon Orchestrator'), h('option', { value: 'single', selected: s.manager === 'single' }, 'One thread each, no orchestrator'))),
  num('s-max', 'Agents working at once', s.maxRunning), num('s-repo', 'Agents per project', s.maxPerRepo),
  h('p', { class: 'small muted' }, 'More than one per project means merges and deploys can collide.'),
  S.machines.map((m) => num(`s-m-${m.id}`, `Most at once on ${m.label}`, s.machineLimits[m.id], 'Automatic')),
  h('p', { class: 'small muted' }, 'Automatic starts more while memory, processor and disk allow, and holds back when they are short. A number here is an upper limit on top of that.'),
  h('label', { class: 'row' }, paused, 'Pause: queue approvals but start nothing new'),
  h('div', { class: 'row' }, saveBtn, cancelBtn)), machinesPanel(d), grokPanel());
  d.showModal();
});

/* ---------- account priority ---------- */
const clock = (t) => new Date(t).toLocaleString('en-GB', { ...(new Date(t).toDateString() === new Date().toDateString() ? {} : { weekday: 'short' }), hour: '2-digit', minute: '2-digit' });
const ahead = (t) => t && Date.parse(t) > Date.now();

/** One list with a line across it: accounts above the line are used first, in order, and the rest are left to the routing guide. */
function openPriority() {
  if (!S?.accounts) return;
  const d = $('#priority');
  const keyOf = (a) => `${a.driver}|${a.label}`;
  const saved = new Map((S.settings.accountPriority ?? []).map((p) => [keyOf(p), p]));
  // An account that is missing just now, such as on a sleeping laptop, keeps its place.
  const missing = [...saved.values()].filter((p) => !S.accounts.some((a) => keyOf(a) === keyOf(p))).map((p) => ({ driver: p.driver, label: p.label, missing: true }));
  const accounts = [...S.accounts, ...missing];
  const said = h('p', { class: 'sr-only', role: 'status' });
  const hint = h('li', { class: 'order-hint' }, 'Drag an account here to use it before all others.');
  const line = h('li', { class: 'order-line' }, h('b', {}, 'Automatic'), h('span', { class: 'small muted' }, 'Your routing guide chooses'));
  const list = h('ul', { class: 'order' }, hint, line);
  const rows = accounts.map((a) => {
    const p = saved.get(keyOf(a));
    const used = (name, pct, at) => pct != null && `${name} ${Math.round(pct)}% used${ahead(at) ? `, resets ${clock(at)}` : ''}`;
    const facts = [used('Session', a.sessionUsedPct, a.sessionResetsAt), used('Week', a.weeklyUsedPct, a.weeklyResetsAt)].filter(Boolean);
    const back = [[a.sessionUsedPct, a.sessionResetsAt], [a.weeklyUsedPct, a.weeklyResetsAt]].filter(([pct, at]) => pct >= 98 && ahead(at)).map(([, at]) => at).sort().at(-1);
    const near = (x, y) => x && y && Math.abs(Date.parse(x) - Date.parse(y)) < 60_000;
    const ends = [['', 'Until I change it']];
    if (ahead(a.sessionResetsAt)) ends.push([a.sessionResetsAt, `Until the session resets, ${clock(a.sessionResetsAt)}`]);
    if (ahead(a.weeklyResetsAt)) ends.push([a.weeklyResetsAt, `Until the week resets, ${clock(a.weeklyResetsAt)}`]);
    const kept = p?.until && (ends.find(([v]) => near(v, p.until)) ?? (ends.push([p.until, `Until ${clock(p.until)}`]), ends.at(-1)));
    const until = h('select', { 'aria-label': `How long ${a.label} goes first` }, ends.map(([v, t]) => h('option', { value: v, selected: v === (kept?.[0] ?? '') }, t)));
    const grip = h('button', { type: 'button', class: 'grip', 'aria-label': `Move ${a.label}`, title: 'Drag, or use the up and down arrow keys' }, h('span', { 'aria-hidden': 'true' }));
    const toggle = h('button', { type: 'button', onclick: () => {
      if (isFirst(row)) list.append(row); else line.before(row);
      settle(row); toggle.focus();
    } });
    const row = h('li', { class: 'order-row' }, grip,
      h('div', { class: 'order-name' }, h('b', {}, a.label), (a.missing ? ['Not available at the moment'] : facts.length ? facts : ['Usage unknown']).map((t) => h('span', { class: 'small muted' }, t)),
        a.spent && h('span', { class: 'small warn' }, `Used up${back ? ` until ${clock(back)}` : ''}. Others are used meanwhile.`)), toggle, until);
    grip.addEventListener('keydown', (e) => {
      if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      if (e.key === 'ArrowUp') { if (!isFirst(row)) line.before(row); else if (row.previousElementSibling !== hint) row.previousElementSibling.before(row); }
      else if (isFirst(row)) row.nextElementSibling.after(row);
      settle(row); grip.focus();
    });
    return Object.assign(row, { account: a, until, toggle, grip });
  });
  const isFirst = (row) => Boolean(row.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING);
  const chosen = () => [...list.children].filter((el) => el.account && isFirst(el));
  function paint() {
    hint.hidden = chosen().length > 0;
    for (const r of rows) {
      const on = isFirst(r);
      r.until.hidden = !on;
      r.toggle.textContent = on ? 'Automatic' : 'Use first';
      r.toggle.setAttribute('aria-label', on ? `Return ${r.account.label} to automatic` : `Use ${r.account.label} first`);
    }
  }
  /** Order below the line means nothing, so keep it steady there. */
  function settle(row) {
    const top = chosen();
    list.append(...rows.filter((r) => !top.includes(r)));
    paint();
    row.scrollIntoView({ block: 'nearest' });
    said.textContent = isFirst(row) ? `${row.account.label} is number ${top.indexOf(row) + 1} of ${top.length} to use first` : `${row.account.label} is automatic`;
  }

  // Pointer events rather than HTML drag and drop, which phones do not support. The list holds the capture because it never moves.
  let drag = null;
  list.addEventListener('pointerdown', (e) => {
    const row = e.target.closest('.grip')?.closest('.order-row');
    if (!row || e.button || drag) return;
    drag = { row, id: e.pointerId, before: [...list.children], y: e.clientY };
    list.setPointerCapture(e.pointerId);
    row.classList.add('is-dragging');
    requestAnimationFrame(edge);
  });
  /** Scroll a long list while the pointer is held near the top or bottom. */
  function edge() {
    if (!drag) return;
    const { top, bottom } = d.getBoundingClientRect();
    const past = Math.min(0, drag.y - top - 56) || Math.max(0, drag.y - bottom + 100);
    const by = Math.sign(past) * Math.min(24, Math.ceil(Math.abs(past) / 2)); // faster nearer the edge
    const was = d.scrollTop;
    if (by) d.scrollTop += by;
    if (d.scrollTop !== was) place();
    requestAnimationFrame(edge);
  }
  list.addEventListener('pointermove', (e) => {
    if (drag?.id !== e.pointerId) return;
    drag.y = e.clientY;
    place();
  });
  function place() {
    const next = [...list.children].find((el) => el !== drag.row && el !== hint && drag.y < el.getBoundingClientRect().top + el.offsetHeight / 2) ?? null;
    if (next === drag.row.nextElementSibling) return;
    list.insertBefore(drag.row, next);
    paint();
  }
  const drop = (e) => {
    if (drag?.id !== e.pointerId) return;
    const { row, before } = drag;
    drag = null;
    row.classList.remove('is-dragging');
    if (e.type === 'pointercancel') { list.append(...before); return paint(); }
    settle(row);
    row.grip.focus({ focusVisible: false });
  };
  for (const type of ['pointerup', 'pointercancel']) list.addEventListener(type, drop);

  for (const key of saved.keys()) line.before(rows.find((r) => keyOf(r.account) === key));
  list.append(...rows.filter((r) => !saved.has(keyOf(r.account))));
  paint();

  const saveBtn = h('button', { class: 'primary', type: 'submit' }, 'Save');
  const cancelBtn = h('button', { type: 'button', onclick: () => d.close() }, 'Cancel');
  fill(d, h('form', { onsubmit: (e) => {
    e.preventDefault();
    const accountPriority = chosen().map((r) => ({ driver: r.account.driver, label: r.account.label, until: r.until.value || null }));
    void withBusy(saveBtn, 'Saving…', async () => {
      try {
        await call('/api/settings', { accountPriority });
        d.close();
        toast(accountPriority.length ? `${accountPriority[0].label} goes first from now on` : 'Every account is automatic');
        await refresh(true);
        pollPlan?.(true);
      } catch (err) { toast(err.message, { error: true }); }
    }, [cancelBtn]);
  } }, h('h2', { id: 'priority-title', style: 'font-size:18px' }, 'Which account goes first'),
  h('p', { class: 'small muted' }, 'Accounts above the line are used in order, each until it runs out. This covers new and queued work. Running agents and models you picked yourself stay as they are.'),
  list, said, h('div', { class: 'row' }, saveBtn, cancelBtn)));
  d.showModal();
}
$('#open-priority').addEventListener('click', openPriority);

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || !['decide', 'later'].includes(view) || $('dialog[open]') || !S) return;
  if (e.target.matches('textarea, select, input:not([type=checkbox])')) { if (e.key === 'Escape') e.target.blur(); return; }
  const act = { j: () => step(1), k: () => step(-1), a: () => $('#do-approve')?.click(), l: () => $('#do-later')?.click(), x: () => $('#do-close')?.click(), c: () => $('#comment')?.focus(), '/': () => { $('.filters details').open = true; $('#q').focus(); } }[e.key];
  if (act) { e.preventDefault(); act(); }
});

/* ---------- state sync & polling ---------- */
/** The state that a reply of changes makes from the exact state it was worked out against. Neither is edited. */
function applyChanges(old, d) {
  if (d.epoch !== old.epoch || d.from !== old.rev) throw new Error('Changes to another state');
  const next = { ...old, ...d.set, rev: d.rev };
  for (const [name, { size, gone, at, put }] of Object.entries(d.lists)) {
    const out = new Set([...gone, ...put.map((r) => r.id)]);
    const list = old[name].filter((r) => !out.has(r.id));
    put.forEach((r, n) => list.splice(at[n], 0, r)); // in order, so each lands in its final place
    if (list.length !== size) throw new Error('Changes to another state');
    next[name] = list;
  }
  return next;
}

/** The server's state, or null if it is still `from`. */
async function readState(from, force, opts) {
  // A state without an epoch came from an older server, which only compares revs.
  const query = from?.epoch ? `?rev=${from.rev}&epoch=${from.epoch}` : from && !stale && !force ? `?rev=${from.rev}` : '';
  const d = await call(`/api/state${query}`, null, opts);
  if (d.unchanged) return null;
  if (d.from === undefined) return d;
  try { return applyChanges(from, d); } catch { return call('/api/state', null, opts); }
}

async function refresh(force = false, quiet = false) {
  const from = base;
  const shown = S;
  const next = await readState(from, force, { quiet });
  conn = 'online';
  failCount = 0;
  lastError = '';
  stale = false;
  // An answer overtaken by a newer one is dropped. A decision the server had already heard of and does not show goes too.
  const late = next && base !== from && next.epoch && next.epoch === base.epoch && next.rev < base.rev;
  if (late || (!next && (S === base || base !== from || S !== shown))) return drawFrame();
  const hadState = Boolean(S);
  const before = S?.issues.find((i) => i.id === current)?.ai;
  if (next) { base = next; store.set('state_cache', next); }
  S = base;
  draw(!hadState);
  // Keep the actual inputs, including focus and manual routing, while the first advice arrives.
  const issue = current && !before && S.issues.find((i) => i.id === current);
  if (issue?.ai && $('#classification')) {
    $('#classification').replaceWith(classification(issue));
    if (!$('#close').dataset.opened) $('#close').replaceWith(closePanel([issue.id], issue));
    if (issue.ai.achievable === 'answer_first') $('#note').placeholder = 'Answer the question above';
    pollPlan?.(true);
  }
}

let pollTimer = null;
let pollInFlight = false;
function schedulePoll() {
  clearTimeout(pollTimer);
  if (!navigator.onLine || document.hidden) return;
  const base = 4000;
  const delay = failCount ? Math.min(30_000, 4000 * (2 ** Math.min(failCount, 3))) : base;
  pollTimer = setTimeout(() => void runPoll(false), delay);
}

async function runPoll(force = false) {
  if (pollInFlight) return;
  if (!navigator.onLine) {
    conn = 'offline';
    drawFrame();
    return;
  }
  pollInFlight = true;
  clearTimeout(pollTimer);
  try {
    const quiet = Boolean(S) && !stale && !force;
    // Work and host data can arrive independently. Never hold one up for the other.
    const readings = workspace.read().then(changed => {
      if (!changed || !S) return;
      if (['overview', 'hosts', 'unhealthy', 'waiting', 'jobs'].includes(view)) draw(false);
      else drawFrame();
    });
    const [work, hosts] = await Promise.allSettled([refresh(force, quiet), readings]);
    if (work.status === 'rejected') throw work.reason;
    if (hosts.status === 'rejected') throw hosts.reason;
  } catch (e) {
    if (!isAbort(e)) {
      failCount += 1;
      lastError = e.message;
      conn = navigator.onLine ? 'reconnecting' : 'offline';
      drawFrame();
      if (!S) drawBootError(e.message);
    }
  } finally {
    pollInFlight = false;
    pollPlan?.();
    schedulePoll();
  }
}

function triggerPoll(force = false) {
  conn = navigator.onLine ? 'connecting' : 'offline';
  drawFrame();
  return runPoll(force);
}

window.addEventListener('online', () => { failCount = 0; void triggerPoll(true); });
window.addEventListener('offline', () => { clearTimeout(pollTimer); pollPlan?.(); conn = 'offline'; drawFrame(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(pollTimer); else if (navigator.onLine) void runPoll(false); });

/* ---------- boot ---------- */
showScreen();
const cachedState = store.get('state_cache', null);
if (cachedState && Array.isArray(cachedState.issues) && Array.isArray(cachedState.jobs) && cachedState.status && cachedState.settings && Array.isArray(cachedState.machines) && cachedState.t3) {
  S = base = cachedState;
  stale = true;
  draw(true);
} else {
  drawFrame();
  drawBootSkeleton();
}
void runPoll(true);
