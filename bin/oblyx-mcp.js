#!/usr/bin/env node
// Oblyx MCP: a stdio bridge to the hosted Oblyx MCP server.
//
// MCP apps that only speak stdio start this program; it forwards every JSON-RPC message,
// one per line, to <OBLYX_BASE_URL>/mcp over HTTPS with your key, and writes the replies
// back to stdout. No dependencies, no state besides the MCP session id, nothing logged
// except errors on stderr.

import { createInterface } from 'node:readline';

const VERSION = '0.1.0';
const BASE = (process.env.OBLYX_BASE_URL || 'https://oblyx.app').replace(/\/+$/, '');
const KEY = process.env.OBLYX_API_KEY || '';
const URL_MCP = `${BASE}/mcp`;

const log = (...a) => process.stderr.write(`[oblyx-mcp] ${a.join(' ')}\n`);
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rpcError = (id, code, message) => out({ jsonrpc: '2.0', id, error: { code, message } });

if (process.argv.includes('--version') || process.argv.includes('-v')) { console.log(VERSION); process.exit(0); }
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`oblyx-mcp ${VERSION}: stdio bridge to ${URL_MCP}

Set OBLYX_API_KEY (from https://oblyx.app/console#/keys) and add this command to your MCP app.
Optional: OBLYX_BASE_URL (default https://oblyx.app).`);
  process.exit(0);
}
if (!KEY) log('OBLYX_API_KEY is not set; every call will be refused. Get a key at https://oblyx.app/console#/keys');

let sessionId = null;

async function forward(msg) {
  const ids = (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.id !== undefined && m.method).map((m) => m.id);
  let res;
  try {
    res = await fetch(URL_MCP, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${KEY}`,
        'User-Agent': `oblyx-mcp/${VERSION}`,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify(msg),
    });
  } catch (err) {
    log(`network error: ${err.message}`);
    return ids.forEach((id) => rpcError(id, -32000, `Could not reach ${URL_MCP}: ${err.message}`));
  }

  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;

  if (res.status === 202 || res.status === 204) return; // notification accepted, nothing to send back
  const type = res.headers.get('content-type') || '';
  const text = await res.text();

  if (!res.ok) {
    let reason = text.slice(0, 300);
    try { const j = JSON.parse(text); if (j.jsonrpc) return out(j); reason = j.error?.message || j.error || reason; } catch {}
    const hint = res.status === 401 ? ' (check OBLYX_API_KEY)' : res.status === 402 ? ' (balance or key spend cap reached)' : '';
    log(`HTTP ${res.status}${hint}: ${reason}`);
    return ids.forEach((id) => rpcError(id, -32000, `Oblyx returned ${res.status}${hint}: ${reason}`));
  }

  if (type.includes('text/event-stream')) {
    // Streamable HTTP may answer with SSE: each `data:` event is one JSON-RPC message.
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) { try { out(JSON.parse(data)); } catch { log('skipped a malformed event'); } }
    }
    return;
  }
  if (!text.trim()) return;
  try {
    const j = JSON.parse(text);
    (Array.isArray(j) ? j : [j]).forEach(out);
  } catch {
    log('the server sent something that is not JSON');
    ids.forEach((id) => rpcError(id, -32603, 'Invalid response from Oblyx'));
  }
}

// Keep messages in order: each one is sent after the previous answer arrived.
let queue = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { queue = queue.then(() => rpcError(null, -32700, 'Parse error')); return; }
  queue = queue.then(() => forward(msg)).catch((err) => log(err.stack || err.message));
});
rl.on('close', () => { queue.finally(() => process.exit(0)); });
