'use strict';
/*
 * MCP OAuth sign-in from the app: what an mcp_authenticate reply becomes
 * (an http(s) page to open, or an error), the feature check on the SDK call,
 * and conv:mcp-auth's input checks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-mcp-auth-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

const handlers = new Map();
const fakeElectron = { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } };
const load = Module._load;
Module._load = function loadWithFakeElectron(request, ...rest) {
  return request === 'electron' ? fakeElectron : load.call(this, request, ...rest);
};

const { Conversation } = require('../src/main/runner');
const { mcpAuthOf } = require('../src/main/sdk-shapes');
const { NOT_RUNNING } = require('../src/main/ipc/common');

const conversations = new Map();
require('../src/main/ipc/conv').register({ conversations, send() {} });
const call = (payload) => handlers.get('conv:mcp-auth')(null, payload);

// The shape Claude Code 2.1.341 answered with for a needs-auth server.
const REPLY = {
  authUrl: 'https://auth.example.com/oauth/authorize?response_type=code&state=s',
  requiresUserAction: true,
  callbackExpected: true,
  redirectScheme: 'localhost',
  state: 's',
  callbackPort: 8400,
};

test('a localhost sign-in gives only the page to open', () => {
  assert.deepEqual(mcpAuthOf(REPLY), { ok: true, url: REPLY.authUrl });
  assert.deepEqual(mcpAuthOf({ requiresUserAction: false }), { ok: true, url: null });
});

test('a reply with no web page, or a callback the app cannot catch, is an error', () => {
  for (const authUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'claude://x', 'not a url', undefined, 42]) {
    assert.equal(mcpAuthOf({ ...REPLY, authUrl }).ok, false, String(authUrl));
  }
  assert.match(mcpAuthOf({ ...REPLY, redirectScheme: 'custom' }).error, /callback/);
  for (const bad of [null, undefined, 'x', 7]) assert.equal(mcpAuthOf(bad).ok, false);
});

test('the SDK call is feature-detected and its failures come back as errors', async () => {
  const c = new Conversation({ profileId: 'ai', cwd: data, emit() {} });
  assert.equal((await c.mcpAuthenticate('x')).ok, false, 'not attached');
  c.query = {};
  assert.equal((await c.mcpAuthenticate('x')).unsupported, true);
  const asked = [];
  c.query = { mcpAuthenticate: async (...args) => (asked.push(args), REPLY) };
  assert.deepEqual(await c.mcpAuthenticate('jira'), { ok: true, url: REPLY.authUrl });
  assert.deepEqual(asked, [['jira']], 'no redirectUri: Claude Code listens on localhost');
  c.query = { mcpAuthenticate: async () => { throw new Error('mcp_client_registration_unavailable'); } };
  assert.deepEqual(await c.mcpAuthenticate('jira'), { ok: false, error: 'mcp_client_registration_unavailable' });
});

test('conv:mcp-auth checks its input before asking the chat', async () => {
  const asked = [];
  conversations.set('c1', { mcpAuthenticate: async (name) => (asked.push(name), { ok: true, url: null }) });
  try {
    assert.deepEqual(await call({ conversationId: 'gone', name: 'jira' }), { ok: false, error: NOT_RUNNING });
    for (const name of [undefined, '', 7, 'x'.repeat(201)]) assert.equal((await call({ conversationId: 'c1', name })).ok, false, String(name));
    assert.deepEqual(asked, []);
    assert.deepEqual(await call({ conversationId: 'c1', name: 'jira' }), { ok: true, url: null });
    assert.deepEqual(asked, ['jira']);
  } finally {
    conversations.delete('c1');
  }
});
