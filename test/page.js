import fs from 'node:fs';
import vm from 'node:vm';

/* Runs the whole of public/app.js against a small stand-in for a browser: the parts of the DOM the page uses, a server
   made of functions, and timers that never fire, so a test decides when the page polls. It has no layout or styles. */

const read = (name) => fs.readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());

class Node {
  parentNode = null;
  get isConnected() { return this.parentNode?.isConnected ?? false; }
  get nextElementSibling() { const all = this.parentNode.children; return all[all.indexOf(this) + 1] ?? null; }
  remove() { const kids = this.parentNode?.childNodes; if (kids) { kids.splice(kids.indexOf(this), 1); this.parentNode = null; } }
  replaceWith(...kids) { const { parentNode } = this; const at = parentNode.childNodes.indexOf(this); this.remove(); parentNode.put(at, kids); }
  after(...kids) { this.parentNode.put(this.parentNode.childNodes.indexOf(this) + 1, kids); }
  before(...kids) { this.parentNode.put(this.parentNode.childNodes.indexOf(this), kids); }
}
class Text extends Node {
  constructor(data) { super(); this.data = String(data); }
  get textContent() { return this.data; }
}

/** One part of a selector, such as input:not([type=radio]).wide, as a test of an element. */
function compound(part) {
  const tests = [...part.matchAll(/:not\(([^)]*)\)|:([\w-]+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="?([^\]"]*)"?)?\]|([\w-]+)|\*/g)].map(([, not, state, id, cls, attr, value, tag]) => {
    if (not) { const inner = compound(not); return (el) => !inner(el); }
    if (state) { if (state !== 'checked') throw new Error(`:${state} is not supported here`); return (el) => el.checked; }
    if (id) return (el) => el.id === id;
    if (cls) return (el) => el.classList.contains(cls);
    if (attr) return (el) => el.hasAttribute(attr) && (value === undefined || el.getAttribute(attr) === value);
    return tag ? (el) => el.tag === tag : () => true;
  });
  return (el) => tests.every((t) => t(el));
}
const matches = (el, selector) => selector.split(/,(?![^(]*\))/).some((one) => {
  const steps = one.trim().split(/\s*(>)\s*|\s+/).filter(Boolean);
  const back = (at, n) => {
    if (!compound(steps[n])(at)) return false;
    if (n === 0) return true;
    if (steps[n - 1] === '>') return at.parentNode instanceof Element && back(at.parentNode, n - 2);
    for (let up = at.parentNode; up instanceof Element; up = up.parentNode) if (back(up, n - 1)) return true;
    return false;
  };
  return back(el, steps.length - 1);
});

class Element extends Node {
  childNodes = []; attrs = new Map(); listeners = []; dataset = {}; style = {}; scrollTop = 0; offsetWidth = 0;
  hidden = false; disabled = false; ticked = false; selected = false; open = false;
  constructor(tag, page) { super(); this.tag = tag; this.page = page; }
  get isConnected() { return this === this.page.body || super.isConnected; }
  get children() { return this.childNodes.filter((n) => n instanceof Element); }
  get childElementCount() { return this.children.length; }
  isEqualNode(other) {
    return other instanceof Element && other.tag === this.tag
      && other.attrs.size === this.attrs.size && [...this.attrs].every(([k, v]) => other.attrs.get(k) === v)
      && other.childNodes.length === this.childNodes.length
      && this.childNodes.every((n, i) => n instanceof Text ? n.data === other.childNodes[i].data : n.isEqualNode(other.childNodes[i]));
  }
  get firstElementChild() { return this.children[0] ?? null; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(s) { this.replaceChildren(String(s)); }
  set innerHTML(s) { this.replaceChildren(s.replace(/<[^>]*>/g, '')); }
  put(at, kids) {
    const nodes = kids.map((k) => (k instanceof Node ? k : new Text(k)));
    const next = this.childNodes.slice(at).find((n) => !nodes.includes(n));
    for (const n of nodes) n.remove();
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, ...nodes);
    for (const n of nodes) n.parentNode = this;
  }
  append(...kids) { this.put(this.childNodes.length, kids); }
  prepend(...kids) { this.put(0, kids); }
  insertBefore(el, at) { this.put(at ? this.childNodes.indexOf(at) : this.childNodes.length, [el]); }
  replaceChildren(...kids) { for (const n of [...this.childNodes]) n.remove(); this.append(...kids); }
  contains(el) { for (let n = el; n; n = n.parentNode) if (n === this) return true; return false; }

  get id() { return this.attrs.get('id') ?? ''; }
  get name() { return this.attrs.get('name') ?? ''; }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(s) { this.attrs.set('class', s); }
  get classList() {
    const all = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const edit = (fn) => { const set = all(); fn(set); this.className = [...set].join(' '); };
    return { contains: (c) => all().has(c), add: (c) => edit((s) => s.add(c)), remove: (c) => edit((s) => s.delete(c)),
      toggle: (c, on = !all().has(c)) => edit((s) => (on ? s.add(c) : s.delete(c))) };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v); else if (typeof this[k] === 'boolean') this[k] = true; }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return k === 'hidden' ? this.hidden : this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }

  get value() {
    if (this.tag === 'select') { const all = this.querySelectorAll('option'); return (all.findLast((o) => o.selected) ?? all.find((o) => !o.disabled))?.value ?? ''; }
    return this.typed ?? this.getAttribute('value') ?? (this.tag === 'option' ? this.textContent : '');
  }
  set value(v) { if (this.tag === 'select') for (const o of this.querySelectorAll('option')) o.selected = o.value === v; else this.typed = String(v); }

  get checked() { return this.ticked; }
  set checked(on) {
    if (on && this.getAttribute('type') === 'radio') for (const el of this.closest('form')?.querySelectorAll('input') ?? []) if (el.name === this.name) el.ticked = false;
    this.ticked = Boolean(on);
  }

  matches(selector) { return matches(this, selector); }
  closest(selector) { for (let el = this; el instanceof Element; el = el.parentNode) if (el.matches(selector)) return el; return null; }
  querySelectorAll(selector) { return this.children.flatMap((el) => [...(el.matches(selector) ? [el] : []), ...el.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  addEventListener(type, fn) { this.listeners.push([type, fn]); }
  fire(type) {
    const event = { type, target: this, preventDefault() {} };
    for (let el = this; el; el = el.parentNode) for (const [on, fn] of el.listeners) if (on === type) fn(event);
  }
  click() {
    if (this.disabled) return;
    const type = this.getAttribute('type');
    if (type === 'radio' || type === 'checkbox') { this.checked = type === 'radio' || !this.checked; this.fire('change'); }
    this.fire('click');
    if (type === 'submit') this.closest('form').fire('submit');
  }
  type(text) { this.focus(); this.value = text; this.fire('input'); }
  choose(value) { this.value = value; this.fire('change'); }
  focus() { this.page.active = this; }
  blur() { if (this.page.active === this) this.page.active = null; }
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

export const issue = (number, over = {}) => ({ id: `example/app#${number}`, repo: 'example/app', number, title: `Issue ${number}`, url: `https://git.invalid/${number}`,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', later: false, prs: [], ai: null, aiError: null, ...over });
export const sorted = (over = {}) => ({ summary: 'A summary', type: 'bug', severity: 'low', achievable: 'agent', achievable_why: 'Small.', needs_from_owner: '',
  suggestion: 'do', suggestion_why: 'Useful.', risks: [], duplicate_of: null, c: 3, ...over });
export const work = (id, over = {}) => ({ id, issue_id: `example/app#${id}`, title: `Issue ${id}`, url: 'https://git.invalid/', state: 'queued', created_at: 1, ...over });
const PLAN = { machines: [{ id: 'pc', label: 'PC', ok: true, reasons: ['has the project'] }, { id: 'far', label: 'Far', ok: true, reasons: ['has the project'] }],
  models: [{ id: 'a', label: 'Account', models: [{ id: 'm1', name: 'Model 1', effort: null }, { id: 'm2', name: 'Model 2', effort: null }] }],
  choice: { env: 'pc', ranked: [{ account: 'a', model: 'm1', effort: null }] } };

/**
 * Open the page. `api` maps a path to a function of the request's body and query, which may throw or return a promise.
 * Change `server` and call poll() for the page to see it. `sent` lists every write as [path, body].
 */
export async function openPage({ issues = [], jobs = [], api = {}, width = 1280, hash = '#decide' } = {}) {
  const page = { active: null, sent: [] };
  const body = page.body = new Element('body', page);
  for (const [, tag, id, rest] of read('index.html').matchAll(/<(\w+) id="([\w-]+)"([^>]*)>/g)) {
    const el = new Element(tag, page);
    el.setAttribute('id', id); el.hidden = / hidden/.test(rest);
    body.append(el);
  }
  const server = page.server = { rev: 1, issues, jobs, run: null, grok: {}, accounts: [], machines: [], t3: { connected: true }, status: { syncing: false, sorting: 0, errors: [], lastSync: 1 },
    settings: { manager: 'orchestrator', maxRunning: 4, maxPerRepo: 1, paused: false, machineLimits: {}, accountPriority: [] } };
  const routes = { '/api/state': () => structuredClone(server), '/api/plan': () => structuredClone(PLAN),
    '/api/issue': () => ({ state: 'OPEN', bodyHTML: 'Text', commentCount: 0, comments: [] }), ...api };
  async function fetch(path, { body: text, signal }) {
    const url = new URL(path, 'http://page.invalid');
    const given = text && JSON.parse(text);
    if (given) page.sent.push([url.pathname, given]);
    const stop = new Promise((_, no) => { signal.addEventListener('abort', () => no(new DOMException('Aborted', 'AbortError'))); });
    try {
      const data = await Promise.race([stop, (async () => (routes[url.pathname] ?? (() => ({ ok: true, failed: [] })))(given, url.searchParams))()]);
      return { status: 200, ok: true, json: async () => data };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      return { status: 400, ok: false, json: async () => ({ error: e.message }) };
    }
  }
  const document = { createElement: (tag) => new Element(tag, page), createTextNode: (s) => new Text(s), hidden: false, addEventListener() {},
    querySelector: (s) => body.querySelector(s), getElementById: (id) => body.querySelectorAll('*').find((el) => el.id === id) ?? null,
    get activeElement() { return page.active?.isConnected ? page.active : body; } };
  const saved = new Map();
  const sandbox = { document, fetch, console, URLSearchParams, AbortController, DOMException, TextDecoder, performance, navigator: { onLine: true }, location: { hash }, innerWidth: width,
    window: { addEventListener() {} }, CSS: { supports: () => false }, setTimeout: () => 0, clearTimeout() {},
    localStorage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k) } };
  vm.runInNewContext(`${read('workspace.js').replaceAll('export function', 'function')}\n${read('app.js').replace(/^import .*\n/, '')}\nthis.app = { runPoll, go };`, sandbox);

  const settle = page.settle = async () => { for (let n = 0; n < 30; n += 1) await new Promise(setImmediate); };
  page.$ = (s) => body.querySelector(s);
  page.$$ = (s) => body.querySelectorAll(s);
  page.button = (label, within = body) => within.querySelectorAll('button').find((b) => b.textContent === label && !b.closest('[hidden]'));
  page.tick = (number) => page.$$('.item').find((el) => el.getAttribute('data-id') === `example/app#${number}`).querySelector('input').click();
  page.open = async (number) => { page.$$('.item').find((el) => el.getAttribute('data-id') === `example/app#${number}`).querySelector('button').click(); await settle(); };
  page.ticked = () => page.$$('.item').filter((el) => el.querySelector('input').checked).map((el) => Number(el.getAttribute('data-id').split('#')[1]));
  page.poll = async () => { server.rev += 1; await sandbox.app.runPoll(); await settle(); };
  page.go = async (view) => { sandbox.app.go(view); await settle(); };
  page.toast = () => { const t = page.$('#toast'); return t.hidden ? null : t.textContent; };
  await settle();
  return page;
}
