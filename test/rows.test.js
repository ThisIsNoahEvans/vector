import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function slice(from, to) {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  assert.ok(start !== -1 && end !== -1, `Could not find ${from} in public/app.js`);
  return src.slice(start, end);
}

/** The few parts of an element that place() uses, counting how often each child is moved. */
class El {
  children = [];
  parent = null;
  moves = 0;
  scrollTop = 0;
  constructor(name) { this.name = name; }
  get isConnected() { return Boolean(this.parent); }
  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling() { return this.parent.children[this.parent.children.indexOf(this) + 1] ?? null; }
  contains(el) { return this.children.includes(el); }
  remove() {
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
    this.moves += 1;
    if (doc.activeElement === this) doc.activeElement = null;
  }
  insertBefore(el, at) {
    if (el.parent) el.remove();
    const n = at ? this.children.indexOf(at) : this.children.length;
    assert.notEqual(n, -1);
    this.children.splice(n, 0, el);
    el.parent = this;
    el.moves += 1;
  }
  focus() { doc.activeElement = this; }
}
const doc = { activeElement: null };
const sandbox = { document: doc };
vm.runInNewContext(`${slice('function place(box, kids)', '\n/** All that a group heading')}\n${slice('const TYPE =', '\nconst CAN')}\n${slice('const SAY =', '\nconst SEVERITY')}\n${slice('const repoName =', '\nconst facet')}\n${slice('const headFace =', '\nfunction groupHead')}\nObject.assign(this, { place, headFace, rowFace, outdated });`, sandbox);
const { place, headFace, rowFace, outdated } = sandbox;
const plain = (v) => JSON.parse(JSON.stringify(v));

const names = (box) => box.children.map((el) => el.name).join('');
function setup(text) {
  const els = Object.fromEntries([...'abcdefghij'].map((n) => [n, new El(n)]));
  const box = new El('box');
  const put = (t) => { for (const el of Object.values(els)) el.moves = 0; place(box, [...t].map((n) => els[n])); assert.equal(names(box), t); return [...t].filter((n) => els[n].moves).join(''); };
  put(text);
  return { els, box, put };
}

test('rows already in order are not touched', () => {
  const { put } = setup('abcdef');
  assert.equal(put('abcdef'), '');
  assert.equal(put('bcdef'), '');
  assert.equal(put('bcgdef'), 'g');
  assert.equal(put('bcgde'), '');
  assert.equal(put('abcgde'), 'a');
  assert.equal(put('bcgdea'), 'a');
  assert.equal(put('abcgde'), 'a');
});

test('any order can follow any other, and focus and scroll position are kept', () => {
  const { els, box, put } = setup('abcdefghij');
  let s = 7;
  const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  for (let n = 0; n < 3000; n += 1) {
    const next = [...'abcdefghij'].filter(() => rnd() < 0.7).map((c) => [rnd(), c]).sort((a, b) => a[0] - b[0]).map((x) => x[1]).join('');
    const focused = box.children[Math.floor(rnd() * box.children.length)] ?? null;
    doc.activeElement = focused;
    box.scrollTop = n;
    put(next);
    assert.equal(doc.activeElement, focused && next.includes(focused.name) ? focused : null);
    assert.equal(box.scrollTop, n);
  }
  assert.ok(els.a);
});

test('focus outside the list is left alone', () => {
  const { put } = setup('abc');
  const search = new El('search');
  doc.activeElement = search;
  put('cab');
  assert.equal(doc.activeElement, search);
});

const ISSUE = { id: 'a/app#1', title: '[Bug] Broken', repo: 'a/app', number: 1, ai: { type: 'bug', severity: 'high', suggestion: 'do', summary: 's' } };

test('a face holds everything a row or heading shows', () => {
  assert.deepEqual(plain(rowFace(ISSUE)), { label: 'Select [Bug] Broken', title: 'Broken', where: 'app #1', sorted: { type: 'Bug', high: true, say: 'Do', sayClass: 'say say-do' } });
  assert.deepEqual(plain(rowFace({ ...ISSUE, ai: null })), { label: 'Select [Bug] Broken', title: 'Broken', where: 'app #1', sorted: null });
  assert.deepEqual(plain(headFace('Agent can finish it', 3)), { label: 'Select all in Agent can finish it', name: 'Agent can finish it', count: '3' });
});

test('a row is out of date for every change it shows, and for nothing else', () => {
  const row = {};
  assert.equal(outdated(row, rowFace(ISSUE)), true, 'a new row is always filled');
  for (const change of [{}, { updatedAt: 'y' }, { later: true }, { ai: { ...ISSUE.ai, summary: 'z' } }]) assert.equal(outdated(row, rowFace({ ...ISSUE, ...change })), false, JSON.stringify(change));
  for (const change of [{ title: 'u' }, { title: '[Task] Broken' }, { repo: 'a/site' }, { number: 2 }, { ai: null }, { ai: { ...ISSUE.ai, type: 'security' } }, { ai: { ...ISSUE.ai, severity: 'low' } }, { ai: { ...ISSUE.ai, suggestion: 'skip' } }]) {
    assert.equal(outdated(row, rowFace({ ...ISSUE, ...change })), true, JSON.stringify(change));
    assert.equal(outdated(row, rowFace(ISSUE)), true, 'and again when it changes back');
  }
});

test('rows and headings are drawn from their face alone', () => {
  // Their only way to an issue would be S, or an argument other than the id and the face.
  for (const [from, to] of [['function groupHead(key, face, ids) {', '\nfunction item('], ['function item(id, face) {', '\nfunction open(']]) assert.doesNotMatch(slice(from, to), /\bS\b|issue|labels|rowFace|headFace/);
});
