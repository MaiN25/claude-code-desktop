#!/usr/bin/env node
// Minimal stdio MCP server with synthetic big replies, used by tools/live-tokens.js.
const readline = require('node:readline');

const rows = Array.from({ length: 1500 }, (_, i) => ({
  key: `PROJ-${1000 + i}`,
  summary: i === 777 ? 'zebra-4711 is the hidden row' : `Ticket ${i} about the lobby screen`,
  status: i === 1200 ? 'Failed: deploy error' : 'Open',
  assignee: { displayName: `Person ${i % 17}` },
  updated: '2026-12-10T10:00:00.000+0000',
}));
const bigJson = JSON.stringify({ total: rows.length, issues: rows, nextCursor: 'cursor-xyz-987' }, null, 2);
const mediumJson = JSON.stringify({ items: rows.slice(0, 300).map(({ key, status }) => ({ key, status })) }, null, 2);
const bigLog = Array.from({ length: 5000 }, (_, i) =>
  i === 3333
    ? '2026-12-12T10:33:33Z ERROR payment failed for order 4242'
    : `2026-12-12T10:${String(i % 60).padStart(2, '0')}:00Z INFO handler=spin user=${(i * 7919) % 100000} took=${i % 90}ms`,
).join('\n');

const tools = [
  { name: 'big_json', description: 'Returns a large list of tickets as JSON.', inputSchema: { type: 'object', properties: {} } },
  { name: 'medium_json', description: 'Returns a medium list of tickets as JSON.', inputSchema: { type: 'object', properties: {} } },
  { name: 'big_log', description: 'Returns a large service log.', inputSchema: { type: 'object', properties: {} } },
];
const text = { big_json: bigJson, medium_json: mediumJson, big_log: bigLog };

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'ccdtest', version: '1.0.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
  } else if (msg.method === 'tools/call') {
    const t = text[msg.params?.name];
    send({ jsonrpc: '2.0', id: msg.id, result: t ? { content: [{ type: 'text', text: t }] } : { content: [{ type: 'text', text: 'unknown tool' }], isError: true } });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
