import { randomUUID } from 'node:crypto';

const LISTS = ['issues', 'jobs'];
const MAX_GONE = 1000;

/**
 * Remembers when each issue, job and other part of the page's state last changed, so a tab can be sent only what is new to it.
 * It compares content, because not every write says that it changed something. It holds one serialised copy of the
 * current state, shared by every tab, and the ids of at most maxGone removed records per list.
 */
export function createChanges({ maxGone = MAX_GONE } = {}) {
  // Revs from before a restart can repeat if the clock moves back, so a tab must also name the process its rev came from.
  const epoch = randomUUID();
  const lists = Object.fromEntries(LISTS.map((k) => [k, { items: new Map(), gone: new Map() }]));
  const parts = new Map();
  let rev = null; // of the content held
  let oldest = null; // the earliest rev that changes are still known from

  /** Hold a new state read at rev `now`. Returns the rev it must be served as, which is always new if the content is. */
  function update({ rev: _, ...state }, now) {
    const at = now === rev ? now + 1 : now;
    let changed = false;
    for (const name of LISTS) {
      const list = lists[name];
      const items = new Map();
      let last = -1;
      state[name].forEach((record, index) => {
        const json = JSON.stringify(record);
        const was = list.items.get(record.id);
        // Records that keep their order need no mention. One that falls behind another has moved, so it is sent again.
        const kept = was?.json === json && was.index > last;
        if (was && was.index > last) last = was.index;
        if (!kept) changed = true;
        // Keep the old string when it is equal, so the new copy can be freed.
        items.set(record.id, { id: record.id, json: was?.json === json ? was.json : json, index, rev: kept ? was.rev : at });
        list.gone.delete(record.id);
      });
      for (const id of list.items.keys()) if (!items.has(id)) { list.gone.set(id, at); changed = true; }
      list.items = items;
    }
    for (const name of Object.keys(state)) {
      if (LISTS.includes(name)) continue;
      const json = JSON.stringify(state[name]) ?? 'null';
      if (parts.get(name)?.json !== json) { parts.set(name, { json, rev: at }); changed = true; }
    }
    oldest ??= at;
    for (const { gone } of Object.values(lists)) {
      for (const [id, when] of gone) {
        if (gone.size <= maxGone) break;
        gone.delete(id);
        oldest = Math.max(oldest, when);
      }
    }
    if (changed || now !== rev) rev = at;
    return rev;
  }

  const head = () => `{"rev":${rev},"epoch":"${epoch}"`;
  const full = () => `${head()},${LISTS.map((k) => `"${k}":[${Array.from(lists[k].items.values(), (r) => r.json).join()}]`).join()},${Array.from(parts, ([k, p]) => `"${k}":${p.json}`).join()}}`;

  /**
   * What changed after rev `from`: removed ids, then changed or added records with their place in the finished list, then
   * whole sections. Null if that is not known, or is no smaller than everything.
   */
  function since(from) {
    if (!Number.isInteger(from) || oldest === null || from < oldest || from > rev) return null;
    let size = 0;
    const changes = LISTS.map((name) => {
      const { items, gone } = lists[name];
      const put = [];
      for (const r of items.values()) { size += r.json.length + 1; if (r.rev > from) put.push(r); }
      const lost = [...gone].filter(([, when]) => when > from).map(([id]) => id);
      if (!put.length && !lost.length) return null;
      return `"${name}":{"size":${items.size},"gone":${JSON.stringify(lost)},"at":[${put.map((r) => r.index).join()}],"put":[${put.map((r) => r.json).join()}]}`;
    }).filter(Boolean);
    const set = [];
    for (const [name, p] of parts) { size += p.json.length; if (p.rev > from) set.push(`"${name}":${p.json}`); }
    const text = `${head()},"from":${from},"lists":{${changes.join()}},"set":{${set.join()}}}`;
    return text.length < size ? text : null;
  }

  return { epoch, update, full, since, held: () => rev };
}
