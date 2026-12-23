import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const SCOPES = 'orchestration:read orchestration:operate';
const b64 = (n) => randomBytes(n).toString('base64url');

/** T3's MCP endpoint, which can act on linked machines. The owner signs in once in the browser; T3 never sees our key and we never see theirs. */
export function createMcp({ file, onChange = () => {} }) {
  let auth = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  let session = null;
  let opening = null;
  let next = 0;
  const pending = new Map();
  const connected = () => Boolean(auth) && auth.expiresAt > Date.now();

  async function begin(base, redirect) {
    const post = await fetch(`${base}/oauth/mcp/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ client_name: 'Issue triage', redirect_uris: [redirect], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
    if (!post.ok) throw new Error(`T3 refused the sign-in request: ${(await post.text()).slice(0, 200)}`);
    const { client_id } = await post.json();
    const [state, verifier] = [b64(24), b64(48)];
    for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000) pending.delete(k);
    pending.set(state, { base, redirect, client_id, verifier, at: Date.now() });
    return `${base}/oauth/mcp/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: redirect, state, scope: SCOPES,
      resource: `${base}/mcp`, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') })}`;
  }

  async function finish(params) {
    const p = pending.get(params.get('state'));
    if (!p) throw new Error('That sign-in has expired. Start it again.');
    pending.delete(params.get('state'));
    if (!params.get('code')) throw new Error(`T3 did not approve it: ${params.get('error_description') || params.get('error') || 'no code'}`);
    const res = await fetch(`${p.base}/oauth/mcp/token`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: params.get('code'), redirect_uri: p.redirect, client_id: p.client_id, code_verifier: p.verifier, resource: `${p.base}/mcp` }) });
    if (!res.ok) throw new Error(`T3 did not issue access: ${(await res.text()).slice(0, 200)}`);
    const t = await res.json();
    auth = { url: `${p.base}/mcp`, token: t.access_token, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000 };
    session = null;
    writeFileSync(file, JSON.stringify(auth), { mode: 0o600 });
    onChange();
  }

  function disconnect() { auth = null; session = null; rmSync(file, { force: true }); onChange(); }

  async function post(message, timeout) {
    const res = await fetch(auth.url, { method: 'POST', signal: AbortSignal.timeout(timeout), body: JSON.stringify({ jsonrpc: '2.0', ...message }),
      headers: { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) } });
    const text = await res.text();
    if (res.status === 401) { disconnect(); throw new Error('T3 access has ended. Connect again in Settings.'); }
    if (!res.ok) { const e = new Error(`T3 answered ${res.status}: ${text.slice(0, 200)}`); e.status = res.status; throw e; }
    session = res.headers.get('mcp-session-id') ?? session;
    if (message.id === undefined) return null;
    const replies = text.trimStart().startsWith('{') ? [JSON.parse(text)] : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
    const reply = replies.find((r) => r.id === message.id);
    if (!reply) throw new Error('T3 sent no answer');
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }

  const open = () => (opening ??= (async () => {
    session = null;
    await post({ id: ++next, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'issue-triage', version: '1' } } }, 10_000);
    await post({ method: 'notifications/initialized' }, 10_000);
  })().finally(() => { opening = null; }));

  async function call(name, args = {}, timeout = 30_000) {
    if (!connected()) throw new Error('Not connected to T3. Connect in Settings.');
    if (!session) await open();
    const request = () => post({ id: ++next, method: 'tools/call', params: { name, arguments: args } }, timeout);
    let result;
    // A 404 means T3 restarted and forgot the session, so nothing ran and asking again is safe.
    try { result = await request(); } catch (e) { if (e.status !== 404) throw e; await open(); result = await request(); }
    const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
    if (result.isError) throw new Error(text.slice(0, 400) || `${name} failed`);
    return result.structuredContent ?? JSON.parse(text);
  }

  return { connected, begin, finish, disconnect, call, expiresAt: () => auth?.expiresAt ?? null };
}
