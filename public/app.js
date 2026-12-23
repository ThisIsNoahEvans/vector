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

const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
let S = null;
let view = 'decide';
let current = null;
let order = [];
const picked = new Set();
const saved = store.get('filters', {});
const F = { can: new Set(saved.can), type: new Set(saved.type), repo: new Set(saved.repo), say: new Set(saved.say), group: saved.group ?? 'can', q: '' };
const saveFilters = () => store.set('filters', { can: [...F.can], type: [...F.type], repo: [...F.repo], say: [...F.say], group: F.group });

async function call(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-triage': '1' }, body: JSON.stringify(body) } : {});
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

const repoName = (r) => r.split('/')[1];
const facet = { can: (i) => i.ai?.achievable ?? 'unsorted', type: (i) => i.ai?.type ?? 'unsorted', repo: (i) => i.repo, say: (i) => i.ai?.suggestion ?? 'unsorted' };
const labels = {
  can: (k) => CAN[k], type: (k) => TYPE[k] ?? 'Not sorted yet', say: (k) => SAY[k] ?? 'Not sorted yet',
  repo: (k) => (S.issues.some((i) => i.repo !== k && repoName(i.repo) === repoName(k)) ? k : repoName(k)),
};
const orders = { can: Object.keys(CAN), type: [...Object.keys(TYPE), 'unsorted'], say: [...Object.keys(SAY), 'unsorted'] };
const liveJob = (id) => S.jobs.find((j) => j.issue_id === id && !['done', 'cancelled'].includes(j.state));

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

/* ---------- frame ---------- */
function drawFrame() {
  const jobs = S.jobs.filter((j) => !['done', 'cancelled'].includes(j.state));
  const need = jobs.filter((j) => j.state === 'needs_you').length;
  const tab = (id, name, n, extra) => h('button', { type: 'button', 'aria-current': view === id ? 'page' : null, onclick: () => go(id) }, name, h('span', { class: 'num' }, String(n)), extra);
  $('#tabs').replaceChildren(tab('decide', 'Decide', inView('decide').length), tab('later', 'Later', inView('later').length),
    tab('jobs', 'Agents', jobs.length, need ? h('span', { class: 'warn small' }, `, ${need} need${need === 1 ? 's' : ''} you`) : null));
  const st = S.status;
  const parts = [st.sorting ? `Sorting ${st.sorting} issues` : st.syncing ? 'Reading GitHub' : st.lastSync ? `Updated ${ago(st.lastSync)}` : 'Starting'];
  if (st.errors.length) parts.push(`${st.errors.length} repo${st.errors.length > 1 ? 's' : ''} could not be read`);
  if (!S.t3.connected) parts.push('Only this PC is connected');
  if (S.settings.paused) parts.push('New agents paused');
  $('#status').textContent = parts.join('. ');
  $('#status').title = st.errors.join('\n');
  $('#refresh').disabled = st.syncing;
}

function go(id) {
  if (view === id) return;
  view = id; current = null; picked.clear(); draw(true);
}

function draw(fresh) {
  drawFrame();
  const main = $('#main');
  if (view === 'jobs') return drawJobs(main);
  if (fresh || !$('.decide', main)) {
    main.replaceChildren(h('div', { class: 'decide' }, h('aside', { class: 'filters', 'aria-label': 'Filters' }), h('section', { class: 'list', 'aria-label': 'Issues' }), h('article', { class: 'detail', 'aria-live': 'off' })));
    drawDetail();
  }
  drawFilters(); drawList();
}

/* ---------- filters ---------- */
function drawFilters() {
  const box = $('.filters');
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
  const search = $('#q') ?? h('input', { type: 'search', id: 'q', placeholder: 'Title, number or summary', oninput: (e) => { F.q = e.target.value; drawFilters(); drawList(); } });
  const any = ['can', 'type', 'repo', 'say'].some((k) => F[k].size) || F.q;
  const groupBy = h('select', { id: 'group', onchange: (e) => { F.group = e.target.value; saveFilters(); drawList(); } },
    [['can', 'What an agent can do'], ['type', 'Type'], ['repo', 'Project'], ['say', 'Suggestion']].map(([v, t]) => h('option', { value: v, selected: F.group === v }, t)));
  box.replaceChildren(h('details', { open }, h('summary', {}, 'Search and filter'), h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Search'), search), h('label', { class: 'field' }, h('span', {}, 'Group by'), groupBy),
    any && h('p', { class: 'field' }, h('button', { class: 'plain', type: 'button', onclick: () => { for (const k of ['can', 'type', 'repo', 'say']) F[k].clear(); F.q = ''; search.value = ''; saveFilters(); drawFilters(); drawList(); } }, 'Clear filters')),
    group('can', 'What an agent can do'), group('say', 'Suggestion'), group('type', 'Type'), group('repo', 'Project'))));
  if (active) document.getElementById(active)?.focus();
}

/* ---------- list ---------- */
function drawList() {
  const box = $('.list');
  const top = box.scrollTop;
  const rows = inView(view).filter((i) => passes(i));
  const key = facet[F.group];
  const groups = Map.groupBy(rows, key);
  const keys = [...groups.keys()].sort(orders[F.group] ? (a, b) => orders[F.group].indexOf(a) - orders[F.group].indexOf(b) : (a, b) => labels.repo(a).localeCompare(labels.repo(b)));
  order = [];
  for (const id of picked) if (!rows.some((r) => r.id === id)) picked.delete(id);
  const kids = keys.flatMap((k) => {
    const list = groups.get(k).sort((a, b) => rank(a) - rank(b) || (a.repo + a.number).localeCompare(b.repo + b.number));
    order.push(...list.map((i) => i.id));
    const on = list.filter((i) => picked.has(i.id)).length;
    return [h('div', { class: 'group' }, h('input', { type: 'checkbox', checked: on === list.length, indeterminate: on > 0 && on < list.length, 'aria-label': `Select all in ${labels[F.group](k)}`,
      onchange: (e) => { for (const i of list) e.target.checked ? picked.add(i.id) : picked.delete(i.id); drawList(); drawDetail(); } }), labels[F.group](k), h('span', { class: 'num' }, String(list.length))),
    ...list.map(item)];
  });
  if (!kids.length) kids.push(h('p', { class: 'empty' }, !S.issues.length ? 'Reading your issues from GitHub.' : inView(view).length ? 'No issues match these filters.' : view === 'later' ? 'Nothing put off. Issues you mark Later wait here.' : 'Every open issue has a decision. New ones appear here within ten minutes.'));
  box.replaceChildren(...kids);
  box.scrollTop = top;
}

function item(i) {
  return h('div', { class: 'item', 'data-id': i.id, 'aria-current': i.id === current ? 'true' : null },
    h('input', { type: 'checkbox', checked: picked.has(i.id), 'aria-label': `Select ${i.title}`, onchange: (e) => { e.target.checked ? picked.add(i.id) : picked.delete(i.id); drawList(); drawDetail(); } }),
    h('button', { type: 'button', onclick: () => open(i.id) }, h('b', {}, i.title.replace(/^\[[^\]]+\]\s*/, '')),
      h('small', {}, h('span', {}, `${repoName(i.repo)} #${i.number}`), i.ai && h('span', {}, TYPE[i.ai.type]), i.ai?.severity === 'high' && h('span', { class: 'warn' }, 'High'), i.ai && h('span', { class: `say say-${i.ai.suggestion}` }, SAY[i.ai.suggestion]))));
}

function open(id) {
  current = id; picked.clear();
  drawList(); drawDetail();
  $('.decide').classList.toggle('reading', Boolean(id));
  $('.detail').scrollTop = 0;
  $('.item[aria-current]')?.scrollIntoView({ block: 'nearest' });
}
const step = (n) => { const at = order.indexOf(current); const next = order[at < 0 ? 0 : at + n]; if (next) open(next); };

/* ---------- decisions ---------- */
async function decide(ids, path, body, done, undo) {
  const at = order.indexOf(ids[0]);
  try {
    const out = await call(path, { ids, ...body });
    const good = ids.length - out.failed.length;
    if (out.failed.length) toast(`${good ? `${good} ${done}. ` : ''}${out.failed.length} failed: ${out.failed[0].error}`);
    else toast(`${ids.length === 1 ? 'Issue' : `${ids.length} issues`} ${done}`, undo && (() => undo(ids)));
    if (good) {
      const left = order.filter((id) => !ids.includes(id) || out.failed.some((f) => f.id === id));
      picked.clear(); current = null;
      await refresh(true);
      const next = left[Math.min(Math.max(at, 0), left.length - 1)];
      if (ids.length === 1 && next && innerWidth > 760) open(next); else { drawDetail(); $('.decide')?.classList.remove('reading'); }
    }
  } catch (e) { toast(e.message); }
}
const approve = (ids, pick, note) => decide(ids, '/api/approve', { pick, note }, 'approved', async () => {
  const live = S.jobs.filter((j) => ids.includes(j.issue_id) && j.state === 'queued');
  await Promise.all(live.map((j) => call('/api/job', { id: j.id, action: 'cancel' })));
  await refresh(true);
  toast(live.length === ids.length ? 'Approval withdrawn' : 'Some agents had already started. Stop them in T3.');
});
const later = (ids, on = true) => decide(ids, '/api/later', { later: on }, on ? 'put off' : 'moved back to Decide', async () => { await call('/api/later', { ids, later: !on }); await refresh(true); });
const close = (ids, body) => decide(ids, '/api/close', body, 'closed', async () => { await call('/api/reopen', { ids }); await refresh(true); toast('Reopened'); });

/* ---------- detail ---------- */
let drawing = 0;
function drawDetail() {
  const box = $('.detail');
  if (!box) return;
  drawing += 1;
  if (picked.size) return drawBulk(box, [...picked]);
  const i = S.issues.find((x) => x.id === current);
  if (!i) return box.replaceChildren(h('p', { class: 'empty' }, 'Choose an issue. Then: ', h('b', {}, 'J'), ' and ', h('b', {}, 'K'), ' move, ', h('b', {}, 'A'), ' approves, ', h('b', {}, 'L'), ' puts off, ', h('b', {}, 'X'), ' closes. Tick several to decide them together.'));
  const a = i.ai;
  const fact = (t, ...d) => [h('dt', {}, t), h('dd', {}, ...d)];
  fill(box,
    h('button', { class: 'back', type: 'button', onclick: () => open(null) }, 'Back to list'),
    h('h2', {}, i.title),
    h('p', { class: 'meta' }, ext(i.url, `${repoName(i.repo)} #${i.number}`), h('span', {}, `Opened ${ago(i.createdAt)}`), i.prs.map((p) => ext(p.url, `PR #${p.number} ${p.state.toLowerCase()}`))),
    a ? [h('p', { class: 'lede' }, a.summary), h('dl', { class: 'facts' },
      fact('Suggestion', h('b', {}, SAY[a.suggestion]), `. ${a.suggestion_why}`),
      fact('Agent', h('b', {}, CAN[a.achievable]), `. ${a.achievable_why}`),
      a.needs_from_owner && fact('Needs from you', a.needs_from_owner),
      a.risks.length > 0 && fact('Take care', h('span', { class: 'warn' }, `This ${a.risks.map((r) => RISK[r]).join(', ')}.`)),
      a.duplicate_of && fact('Same as', ext(i.url.replace(/\d+$/, a.duplicate_of), `#${a.duplicate_of} ${S.issues.find((x) => x.repo === i.repo && x.number === a.duplicate_of)?.title ?? ''}`)),
      fact('Type', `${TYPE[a.type]}, ${SEVERITY[a.severity].toLowerCase()} severity, difficulty ${a.c} of 10`))].flat()
      : h('p', { class: 'lede muted' }, i.aiError ? `Could not sort this one: ${i.aiError}. Refresh to try again.` : 'Not sorted yet. The original is below.'),
    approvePanel(i), closePanel([i.id], i),
    h('section', { class: 'section', id: 'original' }, h('h3', {}, 'Original issue'), [90, 75, 82, 40].map((w) => h('div', { class: 'skeleton', style: `width:${w}%` }))));
  void loadOriginal(i, drawing);
}

function approvePanel(i) {
  const machine = h('select', { id: 'machine', disabled: true }, h('option', {}, 'Choosing'));
  const model = h('select', { id: 'model', disabled: true }, h('option', {}, 'Choosing'));
  const effort = h('select', { id: 'effort', disabled: true });
  const why = h('p', { class: 'small muted', id: 'why' });
  const note = h('textarea', { id: 'note', placeholder: i.ai?.achievable === 'answer_first' ? 'Answer the question above' : 'Anything the agent should know (optional)' });
  const mine = drawing;
  let plan = null;
  let env = null; // set only when the owner picks a machine
  let ask = 0;
  const best = () => plan?.choice?.ranked[0] ?? null;
  const find = () => { const [acc, m] = model.value.split('|'); const account = plan.models.find((x) => x.id === acc); return { account, m, spec: account?.models.find((x) => x.id === m) }; };
  const fillEffort = (want) => {
    const e = find().spec?.effort;
    effort.replaceChildren(...(e?.values ?? []).map((v) => h('option', { value: v, selected: v === (want ?? e.default) }, v)));
    effort.disabled = !e;
  };
  const changedModel = () => !best() || model.value !== `${best().account}|${best().model}` || effort.value !== best().effort;
  const explain = () => {
    const m = plan.machines.find((x) => x.id === plan.choice.env);
    const { account } = find();
    fill(why, `${m.label} ${env ? 'is your choice' : 'was picked'}: ${m.reasons.join(', ')}. `,
      account ? `${account.label} has ${account.weeklyUsedPct == null ? 'unknown usage' : `used ${Math.round(account.weeklyUsedPct)}% of its week`}. ` : '',
      changedModel() ? 'The model is your choice. ' : `Your routing guide suggests this model for difficulty ${i.ai?.c ?? 6} of 10. `,
      plan.choice.weaker && 'Stronger models are out of quota, so it may struggle. ',
      (env || changedModel()) && best() && h('button', { type: 'button', class: 'plain', onclick: () => { env = null; void load(); } }, 'Use the suggestions'));
  };
  async function load() {
    const turn = ++ask;
    machine.disabled = model.disabled = effort.disabled = true;
    try {
      const p = await call(`/api/plan?id=${encodeURIComponent(i.id)}${env ? `&env=${env}` : ''}`);
      if (mine !== drawing || turn !== ask) return;
      plan = p;
      machine.replaceChildren(...p.machines.map((m, n) => h('option', { value: m.id, disabled: !m.ok, selected: m.id === (p.choice?.env ?? env) }, m.ok ? `${m.label}${n === 0 ? ' (suggested)' : ''}` : `${m.label}, ${m.reasons[0]}`)));
      machine.disabled = !p.machines.some((m) => m.ok);
      if (!p.choice) { fill(model, h('option', {}, 'None available')); why.textContent = p.error; return; }
      model.replaceChildren(...p.models.map((a) => h('optgroup', { label: `${a.label}${a.weeklyUsedPct == null ? ', usage unknown' : `, ${Math.round(a.weeklyUsedPct)}% of week used`}` }, a.models.map((x) => h('option', { value: `${a.id}|${x.id}` }, x.name)))));
      if (best()) model.value = `${best().account}|${best().model}`;
      fillEffort(best()?.effort); model.disabled = false; explain();
      if (!best()) why.textContent = 'Every suggested account is out of quota. Pick one yourself.';
    } catch (e) { if (mine === drawing && turn === ask) why.textContent = `Could not load machines and models: ${e.message}`; }
  }
  machine.addEventListener('change', () => { env = machine.value; void load(); });
  model.addEventListener('change', () => { fillEffort(); explain(); });
  effort.addEventListener('change', explain);
  void load();
  const submit = () => {
    if (model.disabled) return toast(plan && !plan.choice ? plan.error : 'Still choosing a machine and model');
    const { account, m } = find();
    // Anything left on its suggestion is decided again when the thread starts, from live load and quotas.
    const pick = changedModel() ? { env: plan.choice.env, account: account.id, model: m, effort: effort.disabled ? null : effort.value } : env ? { env } : null;
    void approve([i.id], pick, note.value);
  };
  return h('section', { class: 'panel', id: 'approve' },
    h('label', { class: 'field' }, h('span', {}, 'Machine'), machine),
    h('div', { class: 'fields' }, h('label', { class: 'field' }, h('span', {}, 'Model'), model), h('label', { class: 'field' }, h('span', {}, 'Effort'), effort)), why,
    h('label', { class: 'field' }, h('span', {}, 'Note for the agent'), note),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'primary', id: 'do-approve', onclick: submit }, 'Approve, build and deploy'),
      h('button', { type: 'button', id: 'do-later', onclick: () => later([i.id], view !== 'later') }, view === 'later' ? 'Back to Decide' : 'Later'),
      h('button', { type: 'button', id: 'do-close', 'aria-expanded': 'false', 'aria-controls': 'close', onclick: toggleClose }, 'Close issue')));
}

function toggleClose() {
  const p = $('#close');
  p.hidden = !p.hidden;
  $('#do-close').setAttribute('aria-expanded', String(!p.hidden));
  if (!p.hidden) $('input:checked', p).focus();
}

function closePanel(ids, i) {
  const start = i?.ai?.duplicate_of ? 'duplicate' : i?.ai?.achievable === 'looks_done' ? 'completed' : 'not_planned';
  const dup = h('input', { type: 'number', min: '1', value: String(i?.ai?.duplicate_of ?? ''), inputmode: 'numeric' });
  const dupField = h('label', { class: 'field', hidden: start !== 'duplicate' }, h('span', {}, 'Number of the issue it repeats'), dup);
  const comment = h('textarea', { placeholder: 'Posted on the issue (optional)' });
  const options = [['not_planned', 'Not doing it'], ['completed', 'Already done'], ...(i ? [['duplicate', 'Duplicate']] : [])];
  const panel = h('form', { class: 'panel', id: 'close', hidden: Boolean(i), style: 'margin-top:12px', onsubmit: (e) => {
    e.preventDefault();
    const reason = $('input:checked', panel).value;
    void close(ids, { reason, comment: comment.value, ...(reason === 'duplicate' ? { duplicateOf: Number(dup.value) || null } : {}) });
  } }, h('h3', {}, ids.length > 1 ? `Close ${ids.length} issues on GitHub` : 'Close on GitHub'),
  h('fieldset', { class: 'choices', 'aria-label': 'Reason', onchange: (e) => { dupField.hidden = e.target.value !== 'duplicate'; } }, options.map(([v, t]) => h('label', {}, h('input', { type: 'radio', name: 'reason', value: v, checked: v === start }), t))),
  dupField, h('label', { class: 'field' }, h('span', {}, 'Comment'), comment), h('div', { class: 'row' }, h('button', {}, ids.length > 1 ? `Close ${ids.length} issues` : 'Close issue')));
  return panel;
}

async function loadOriginal(i, token) {
  const html = (s) => { const d = h('div', { class: 'md' }); d.innerHTML = s; d.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; }); return d; }; // sanitised by GitHub; scripts blocked by CSP
  let d;
  try { d = await call(`/api/issue?id=${encodeURIComponent(i.id)}`); } catch (e) {
    if (token === drawing) $('#original').replaceChildren(h('h3', {}, 'Original issue'), h('p', { class: 'warn' }, `Could not load it from GitHub: ${e.message}`));
    return;
  }
  if (token !== drawing) return;
  const box = h('textarea', { id: 'comment', 'aria-label': 'Add a comment' });
  const send = h('button', { type: 'button', onclick: async () => {
    send.disabled = true;
    try { await call('/api/comment', { id: i.id, body: box.value }); toast('Comment posted'); if (token === drawing) { box.value = ''; await loadOriginal(i, token); } } catch (e) { toast(e.message); }
    send.disabled = false;
  } }, 'Post comment');
  $('#thread')?.remove();
  fill($('#original'), h('h3', {}, 'Original issue'), d.state === 'CLOSED' && h('p', { class: 'warn' }, 'This was closed on GitHub since the last refresh.'), html(d.bodyHTML || '<p>No description.</p>'));
  $('#original').after(h('section', { class: 'section', id: 'thread' }, h('h3', {}, d.commentCount ? `Comments (${d.commentCount})` : 'Comments'),
    d.commentCount > d.comments.length && h('p', { class: 'small muted' }, `Showing the latest ${d.comments.length}.`),
    d.comments.map((c) => h('div', { class: 'comment' }, h('p', {}, `${c.author}, `, ext(c.url, ago(c.at))), html(c.html))),
    h('div', { style: 'display:grid;gap:10px;margin-top:14px;justify-items:start' }, box, send)));
}

function drawBulk(box, ids) {
  const list = ids.map((id) => S.issues.find((i) => i.id === id));
  const ask = list.filter((i) => i.ai?.achievable === 'answer_first').length;
  const care = list.filter((i) => i.ai?.risks.length).length;
  fill(box, h('h2', {}, `${ids.length} selected`), h('p', { class: 'meta' }, h('button', { class: 'plain', type: 'button', onclick: () => { picked.clear(); drawList(); drawDetail(); } }, 'Clear selection')),
    h('section', { class: 'panel' }, h('p', {}, `Each gets the best machine and model available when it starts. ${S.settings.manager === 'orchestrator' ? 'Neon Orchestrator starts them and sees them through. ' : ''}${S.settings.maxRunning} run at once, ${S.settings.maxPerRepo} per project; the rest queue.`),
      ask > 0 && h('p', { class: 'warn' }, `${ask} of these ask${ask === 1 ? 's' : ''} you a question first. Approved here, the agent picks the cautious option.`),
      care > 0 && h('p', { class: 'warn' }, `${care} of these carr${care === 1 ? 'ies' : 'y'} a risk, such as live data or permissions.`),
      h('div', { class: 'row' }, h('button', { class: 'primary', type: 'button', onclick: () => approve(ids, null, '') }, `Approve ${ids.length}, build and deploy`), h('button', { type: 'button', onclick: () => later(ids, view !== 'later') }, view === 'later' ? 'Back to Decide' : 'Later'))),
    closePanel(ids),
    h('section', { class: 'section' }, h('h3', {}, 'Selected'), list.map((i) => h('p', { class: 'comment' }, i.title, h('br'), h('span', { class: 'muted small' }, `${repoName(i.repo)} #${i.number}${i.ai ? `. ${CAN[i.ai.achievable]}. Suggestion: ${SAY[i.ai.suggestion].toLowerCase()}` : ''}`)))));
}

/* ---------- agents ---------- */
function drawJobs(main) {
  if (document.activeElement?.closest?.('.job form') && $('.jobs')) return; // do not wipe a reply being typed
  const typed = new Map([...main.querySelectorAll('.job form input')].map((e) => [e.name, e.value]));
  const top = $('.jobs')?.scrollTop ?? 0;
  const box = h('div', { class: 'jobs' }, runPanel());
  for (const [st, name] of JOB_GROUPS) {
    const list = S.jobs.filter((j) => (j.state === 'starting' ? 'running' : j.state) === st).sort((a, b) => (b.ended_at ?? 0) - (a.ended_at ?? 0)).slice(0, 50);
    if (list.length) box.append(h('h2', {}, `${name} (${list.length})`), ...list.map((j) => job(j, typed)));
  }
  if (!S.jobs.length) box.append(h('p', { class: 'empty' }, 'No agents yet. Approve an issue and its thread appears here, with a link into T3.'));
  main.replaceChildren(box);
  box.scrollTop = top;
}

function runPanel() {
  const r = S.run;
  if (!r) return null;
  const words = { active: 'Run in progress', stopped: 'Run stopped', done: 'Last run finished' };
  const left = S.jobs.filter((j) => j.run_id === r.id && !['done', 'cancelled'].includes(j.state)).length;
  return h('section', { class: 'panel run' },
    h('div', { class: 'row' }, h('h2', {}, words[r.state]), h('span', { class: 'muted' }, `${left} left`), r.link && ext(r.link, 'Open orchestrator'),
      r.state === 'stopped' && h('button', { type: 'button', class: 'primary', onclick: async () => { try { await call('/api/run/resume', {}); await refresh(true); } catch (e) { toast(e.message); } } }, 'Start a new orchestrator')),
    r.note && h('p', { class: r.state === 'stopped' || r.note.includes('asked') ? 'warn' : 'muted' }, r.note),
    r.report && h('details', { open: r.state === 'done' }, h('summary', {}, `Rundown, ${ago(r.report_at)}`), h('div', { class: 'report' }, linkify(r.report))));
}
/** Plain text with working links; the report is written by an agent, so it is never treated as HTML. */
const linkify = (text) => text.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 $2').split(/(https?:\/\/[^\s)>\]]+)/).map((s, i) => (i % 2 ? ext(s, s.replace('https://github.com/', '')) : s));

function job(j, typed) {
  const act = async (action, message) => { try { await call('/api/job', { id: j.id, action, message }); document.activeElement?.blur(); await refresh(true); } catch (e) { toast(e.message); } };
  const b = (t, fn) => h('button', { type: 'button', onclick: fn }, t);
  const [repo, n] = j.issue_id.split('#');
  const reply = h('input', { name: `r${j.id}`, 'aria-label': 'Reply to the agent', placeholder: j.run_id ? 'Answer, or empty to accept' : 'Reply, or leave empty to say carry on', value: typed.get(`r${j.id}`) ?? '' });
  const at = j.ended_at ?? j.started_at ?? j.created_at;
  return h('div', { class: 'job' },
    h('div', {}, h('b', {}, j.title), h('p', { class: 'small muted' }, ext(j.url, `${repoName(repo)} #${n}`), `, ${j.pick?.env ? `on ${j.pick.label ?? S.machines.find((m) => m.id === j.pick.env)?.label ?? 'another machine'}, ` : ''}${j.pick?.model ? `${j.pick.model}${j.pick.effort ? ` ${j.pick.effort}` : ''}` : 'model chosen at start'}, ${ago(at)}`),
      (j.detail || j.state === 'starting') && h('p', { class: j.state === 'needs_you' ? 'warn' : 'muted' }, j.detail ?? 'Starting its thread')),
    h('div', { class: 'row' }, j.link && ext(j.link, 'Open thread'), j.state === 'needs_you' && !j.thread_id && !j.run_id && b('Try again', () => act('retry')), (['queued', 'needs_you'].includes(j.state) || (j.run_id && ['running', 'waiting'].includes(j.state))) && b(j.state === 'needs_you' ? 'Back to Decide' : 'Withdraw', () => act('cancel'))),
    j.state === 'needs_you' && (j.thread_id || j.run_id) && h('form', { onsubmit: (e) => { e.preventDefault(); void act('send', reply.value); } }, reply, h('button', {}, j.run_id ? 'Send answer' : 'Send to agent')));
}

/* ---------- shared ---------- */
let toastTimer;
function toast(msg, undo) {
  const t = $('#toast');
  clearTimeout(toastTimer);
  fill(t, msg, undo ? h('button', { class: 'plain', type: 'button', onclick: async () => { t.hidden = true; try { await undo(); } catch (e) { toast(e.message); } } }, 'Undo') : '');
  t.hidden = false;
  toastTimer = setTimeout(() => { t.hidden = true; }, 9000);
}

function grokPanel() {
  const g = S.grok;
  const key = h('p', { class: 'small' });
  return h('section', { class: 'machines' }, h('h3', {}, 'Grok bot'),
    h('p', { class: g.error ? 'small warn' : 'small muted' }, !g.enabled ? 'No webhook is set.' : g.error ? `Messages are not getting through: ${g.error}. They will be sent again.` : 'It is told when an agent needs you, and gets the rundown when a run ends.'),
    h('p', { class: 'small' }, g.publicUrl ? ['To reply from Grok, add this MCP server to the bot: ', h('code', {}, `${g.publicUrl}/mcp`)] : 'To reply from Grok, open this page through your tunnel once so it learns its public address.'),
    key, h('div', { class: 'row' },
      h('button', { type: 'button', onclick: async () => { try { const k = await call('/api/grok'); fill(key, 'Header: ', h('code', { style: 'overflow-wrap:anywhere' }, `Authorization: Bearer ${k.key}`)); } catch (e) { toast(e.message); } } }, 'Show key'),
      g.enabled && h('button', { type: 'button', onclick: async (e) => { e.target.disabled = true; try { await call('/api/grok/test', {}); toast('Test message sent'); } catch (err) { toast(err.message); } e.target.disabled = false; } }, 'Send a test')));
}

function machinesPanel(d) {
  const local = ['127.0.0.1', 'localhost'].includes(location.hostname);
  const line = (m) => h('li', {}, h('b', {}, m.label), h('span', { class: m.reachable ? 'muted' : 'warn' },
    m.reachable ? ` ${m.projects} project${m.projects === 1 ? '' : 's'}${m.running == null ? '' : `, ${m.running} running`}${m.load?.memoryAvailableGb == null ? '' : `, ${Math.round(m.load.memoryAvailableGb)} GB memory free`}, ${m.room.room ? `room for ${m.room.ceiling - m.room.running} more` : `starting nothing new: ${m.room.why}`}` : ` ${m.error ?? 'not answering'}`));
  const days = Math.ceil((S.t3.expiresAt - Date.now()) / 864e5);
  const paste = h('input', { type: 'url', placeholder: 'http://127.0.0.1:4190/t3/callback?...' });
  const act = async (path, body, msg) => { try { await call(path, body); d.close(); toast(msg); await refresh(true); } catch (e) { toast(e.message); } };
  return h('section', { class: 'machines' }, h('h3', {}, 'Machines'), h('ul', {}, S.machines.map(line)),
    S.t3.connected
      ? h('div', { class: 'row' }, h('span', { class: 'small muted' }, `Connected to T3 for ${days} more day${days === 1 ? '' : 's'}.`), h('button', { type: 'button', onclick: () => act('/api/t3/disconnect', {}, 'Disconnected') }, 'Disconnect'))
      : [h('p', { class: 'small muted' }, 'Connect to T3 once so approved issues can also run on your other linked machines.'),
        h('p', {}, h('a', { href: '/t3/connect', target: local ? null : '_blank', rel: 'noopener' }, 'Connect to T3')),
        !local && h('form', { onsubmit: (e) => { e.preventDefault(); void act('/api/t3/finish', { url: paste.value }, 'Connected. Reading your other machines.'); } },
          h('label', { class: 'field' }, h('span', {}, 'After approving, the page will not load. Paste its address here'), paste), h('button', {}, 'Finish connecting'))]);
}

$('#refresh').addEventListener('click', () => call('/api/sync', {}).then(() => refresh(true)).catch((e) => toast(e.message)));
$('#open-settings').addEventListener('click', () => {
  const d = $('#settings');
  const s = S.settings;
  const num = (id, label, v, auto) => h('label', { class: 'field' }, h('span', {}, label), h('input', { id, type: 'number', min: '1', max: '50', value: String(v ?? ''), required: !auto, placeholder: auto ?? '' }));
  const limitOf = (m) => { const v = $(`#s-m-${m.id}`).value; return [m.id, v ? Number(v) : null]; };
  const paused = h('input', { type: 'checkbox', checked: s.paused });
  fill(d, h('form', { onsubmit: async (e) => {
    e.preventDefault();
    try { await call('/api/settings', { manager: $('#s-manager').value, maxRunning: Number($('#s-max').value), maxPerRepo: Number($('#s-repo').value), paused: paused.checked, machineLimits: { ...s.machineLimits, ...Object.fromEntries(S.machines.map(limitOf)) } }); d.close(); await refresh(true); } catch (err) { toast(err.message); }
  } }, h('h2', { style: 'font-size:18px' }, 'Settings'),
  h('label', { class: 'field' }, h('span', {}, 'Approved issues are run by'), h('select', { id: 's-manager' }, h('option', { value: 'orchestrator', selected: s.manager === 'orchestrator' }, 'Neon Orchestrator'), h('option', { value: 'single', selected: s.manager === 'single' }, 'One thread each, no orchestrator'))),
  num('s-max', 'Agents working at once', s.maxRunning), num('s-repo', 'Agents per project', s.maxPerRepo),
  h('p', { class: 'small muted' }, 'More than one per project means merges and deploys can collide.'),
  S.machines.map((m) => num(`s-m-${m.id}`, `Most at once on ${m.label}`, s.machineLimits[m.id], 'Automatic')),
  h('p', { class: 'small muted' }, 'Automatic starts more while memory, processor and disk allow, and holds back when they are short. A number here is an upper limit on top of that.'),
  h('label', { class: 'row' }, paused, 'Pause: queue approvals but start nothing new'),
  h('div', { class: 'row' }, h('button', { class: 'primary' }, 'Save'), h('button', { type: 'button', onclick: () => d.close() }, 'Cancel'))), machinesPanel(d), grokPanel());
  d.showModal();
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || view === 'jobs' || $('#settings').open) return;
  if (e.target.matches('textarea, select, input:not([type=checkbox])')) { if (e.key === 'Escape') e.target.blur(); return; }
  const act = { j: () => step(1), k: () => step(-1), a: () => $('#do-approve')?.click(), l: () => $('#do-later')?.click(), x: () => $('#do-close')?.click(), c: () => $('#comment')?.focus(), '/': () => { $('.filters details').open = true; $('#q').focus(); } }[e.key];
  if (act) { e.preventDefault(); act(); }
});

async function refresh(force) {
  const next = await call(`/api/state${S && !force ? `?rev=${S.rev}` : ''}`);
  if (next.unchanged) return drawFrame();
  const before = S?.issues.find((i) => i.id === current)?.ai;
  S = next;
  draw();
  // Redraw the open issue only when its sorting first arrives, so typed text is never lost.
  if (current && view !== 'jobs' && !before && S.issues.find((i) => i.id === current)?.ai && !$('#note')?.value) drawDetail();
}
async function poll() {
  try { await refresh(); } catch (e) { $('#status').textContent = `Cannot reach the server: ${e.message}`; }
  setTimeout(poll, document.hidden ? 30_000 : 4000);
}
poll();
