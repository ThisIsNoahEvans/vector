import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';

/** An in-memory GitHub that answers the GraphQL queries sent through `gh`. It returns only the fields a query asks for. */
export function fakeGitHub() {
  const repos = new Map();
  // before(query) runs ahead of each answer. It may change the data, or return 'drop', 'cut', 'null' or 'errors'.
  const gh = { repos, calls: 0, bytes: 0, points: 0, before: null };
  const real = cp.spawn;
  cp.spawn = (cmd, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new Readable({ read() {} }), stderr: new Readable({ read() {} }),
      stdin: new Writable({ write: (c, e, done) => done() }), kill() {},
    });
    let code = 1;
    if (cmd === 'gh') {
      const vars = {};
      for (let i = 2; i < args.length; i += 2) { const at = args[i + 1].indexOf('='); vars[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1); }
      const how = gh.before?.(vars.query);
      const ast = parse(vars.query);
      gh.calls++; gh.points += Math.max(1, Math.round(connections(ast) / 100));
      let body = '';
      if (how !== 'drop') {
        const node = ({ id }) => [...repos.values()].find((r) => r.id === id) ?? null;
        const root = { node, repository: ({ owner, name }) => repos.get(`${owner}/${name}`.toLowerCase()) ?? null };
        const data = pick(root, ast, vars);
        if (how === 'null') for (const k of Object.keys(data.repository)) if (/^i\d+$/.test(k)) data.repository[k] = null;
        const lost = 'node' in data && !data.node;
        body = JSON.stringify(lost ? { data, errors: [{ type: 'NOT_FOUND', path: ['node'] }] } : { data });
        if (how === 'cut') body = body.slice(0, body.length / 2);
        gh.bytes += Buffer.byteLength(body);
        code = how === 'errors' || lost ? 1 : 0;
      }
      child.stdout.push(body);
    }
    child.stdout.push(null); child.stderr.push(null);
    setImmediate(() => child.emit('close', code));
    return child;
  };
  syncBuiltinESMExports();
  gh.restore = () => { cp.spawn = real; syncBuiltinESMExports(); };
  return gh;
}

export const connection = (list) => ({ first, last, after }) => {
  const all = list();
  const from = last ? Math.max(0, all.length - last) : after ? all.findIndex((n) => n.id === after) + 1 : 0;
  const nodes = all.slice(from, first ? from + Number(first) : undefined);
  return { totalCount: all.length, nodes, pageInfo: { hasNextPage: from + nodes.length < all.length, endCursor: nodes.at(-1)?.id ?? null } };
};

function parse(query) {
  const t = query.slice(query.indexOf('{')).match(/\.\.\.|"[^"]*"|\$?\w+|[{}():]/g);
  let i = 0;
  const value = () => { if (t[i] !== '{') return t[i++].replaceAll('"', ''); while (t[i++] !== '}'); };
  const set = () => {
    const fields = [];
    for (i++; t[i] !== '}';) {
      if (t[i] === '...') { i += 2; const on = t[i++]; fields.push({ on, fields: set() }); continue; }
      const f = { key: t[i], name: t[i++], args: {} };
      if (t[i] === ':') { f.name = t[i + 1]; i += 2; }
      if (t[i] === '(') { for (i++; t[i] !== ')';) { const k = t[i]; i += 2; f.args[k] = value(); } i++; }
      if (t[i] === '{') f.fields = set();
      fields.push(f);
    }
    i++;
    return fields;
  };
  return set();
}

function pick(obj, fields, vars) {
  const out = {};
  for (const f of fields) {
    if (f.on) { if (obj.__typename === f.on) Object.assign(out, pick(obj, f.fields, vars)); continue; }
    if (!(f.name in obj)) throw new Error(`Fake GitHub has no field ${f.name}`);
    const args = Object.fromEntries(Object.entries(f.args).map(([k, v]) => [k, v?.[0] === '$' ? vars[v.slice(1)] : v]));
    let v = obj[f.name];
    if (typeof v === 'function') v = v(args);
    out[f.key] = v == null || !f.fields ? v ?? null : Array.isArray(v) ? v.map((x) => x && pick(x, f.fields, vars)) : pick(v, f.fields, vars);
  }
  return out;
}

/** GitHub's documented estimate: one request per connection, for every parent it could have. */
function connections(fields, parents = 1) {
  let n = 0;
  for (const f of fields) {
    const size = Number(f.args?.first ?? f.args?.last ?? 0);
    if (size) n += parents;
    if (f.fields) n += connections(f.fields, parents * (size || 1));
  }
  return n;
}
