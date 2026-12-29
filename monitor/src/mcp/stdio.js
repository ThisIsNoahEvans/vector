// Local adapter for MCP clients that launch a subprocess. Only JSON-RPC goes to stdout.
import { createInterface } from 'node:readline';
import { checkHostUrl } from '../transport/companion.js';

async function main() {
  const key = (process.env.VECTOR_MCP_KEY || process.env.APM_MCP_KEY)?.trim();
  if (!key) throw new Error('Set VECTOR_MCP_KEY to the key from Vector settings');
  const url = checkHostUrl(process.env.VECTOR_URL || process.env.APM_MCP_HOST || (process.env.VECTOR_MCP_KEY ? 'http://127.0.0.1:4191' : 'http://127.0.0.1:3780')) + '/mcp';
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  let version;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      continue;
    }
    try {
      const headers = {
        authorization: 'Bearer ' + key,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (version) headers['mcp-protocol-version'] = version;
      const response = await fetch(url, {
        method: 'POST', headers, body: line, redirect: 'error', signal: AbortSignal.timeout(message?.params?.name === 'redeem_limit_reset' ? 75_000 : 30_000),
      });
      if (response.status === 202) continue;
      const reply = await response.json();
      if (reply?.jsonrpc !== '2.0') throw new Error();
      if (message?.method === 'initialize') version = reply.result?.protocolVersion;
      write(reply);
    } catch {
      if (message?.id !== undefined) write({
        jsonrpc: '2.0', id: message.id,
        error: { code: -32000, message: 'Check the MCP host, TLS and bearer key.' },
      });
    }
  }
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
