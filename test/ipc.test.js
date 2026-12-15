'use strict';
/*
 * The IPC wiring, loaded against a stand-in for Electron: every channel the
 * preload exposes has a handler, and handlers answer bad input and missing
 * chats with { ok: false, error } instead of throwing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-ipc-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

const handlers = new Map();
const revealed = [];
const fakeElectron = {
  ipcMain: {
    handle(channel, fn) {
      assert.ok(!handlers.has(channel), `${channel} is handled twice`);
      handlers.set(channel, fn);
    },
  },
  app: { name: 'Claude Code', dock: null },
  dialog: {},
  shell: { showItemInFolder: (target) => revealed.push(target) },
  powerSaveBlocker: {},
  Menu: { setApplicationMenu() {}, buildFromTemplate: (t) => t },
  clipboard: {},
};
const load = Module._load;
Module._load = function loadWithFakeElectron(request, ...rest) {
  return request === 'electron' ? fakeElectron : load.call(this, request, ...rest);
};

const { guarded, fail, NOT_RUNNING } = require('../src/main/ipc/common');
const { ProfileError } = require('../src/main/profiles');

const conversations = new Map();
const sent = [];
const context = { conversations, send: (channel, payload) => sent.push([channel, payload]), window: () => null };
for (const area of ['app', 'providers', 'sessions', 'conv', 'housekeeping']) require(`../src/main/ipc/${area}`).register(context);

const call = (channel, payload) => handlers.get(channel)(null, payload);

test('every channel the preload exposes has a handler, and no other', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  const exposed = [...preload.matchAll(/invoke\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual([...handlers.keys()].sort(), exposed);
});

test('a throw comes back as a failure with its remedy, and a missing payload as {}', async () => {
  const seen = [];
  const safe = guarded((payload) => {
    seen.push(payload);
    throw new ProfileError('No key.', { remedy: 'Open Providers….' });
  });
  assert.deepEqual(await safe(undefined), { ok: false, error: 'No key.', remedy: 'Open Providers….' });
  await safe('not an object');
  assert.deepEqual(seen, [{}, {}]);
  assert.deepEqual(fail(new Error('plain')), { ok: false, error: 'plain' });
});

test('a channel about a chat that is gone says so', async () => {
  for (const channel of ['conv:send', 'conv:permission', 'conv:model', 'conv:compact', 'conv:rewind-files', 'conv:models']) {
    assert.deepEqual(await call(channel, { conversationId: 'gone' }), { ok: false, error: NOT_RUNNING }, channel);
  }
  assert.deepEqual(await call('conv:send', null), { ok: false, error: NOT_RUNNING });
  // Stopping or closing it anyway is fine.
  assert.deepEqual(await call('conv:interrupt', { conversationId: 'gone' }), { ok: true });
  assert.deepEqual(await call('conv:dispose', { conversationId: 'gone' }), { ok: true });
});

test('a running chat gets its own call, with the renderer input checked', async () => {
  const calls = [];
  conversations.set('c1', {
    send: (text, attachments) => (calls.push([text, attachments]), 'uuid-1'),
    respondToPermission: () => false,
  });
  try {
    assert.deepEqual(await call('conv:send', { conversationId: 'c1', text: 'hi', attachments: ['/a.png', 7] }), { ok: true, uuid: 'uuid-1' });
    assert.deepEqual(calls, [['hi', ['/a.png']]]);
    const answered = await call('conv:permission', { conversationId: 'c1', requestId: 'r', decision: 'allow' });
    assert.equal(answered.ok, false);
    assert.match(answered.error, /no longer waiting/);
  } finally {
    conversations.delete('c1');
  }
});

test('a chat that fails to start is not left in the running map', async () => {
  const r = await call('conv:start', { profileId: 'no-such-provider', cwd: data });
  assert.equal(r.ok, false);
  assert.ok(r.error);
  assert.equal(conversations.size, 0);
});

test('compact passes the user\'s instructions, trimmed and checked', async () => {
  const seen = [];
  conversations.set('c2', { compact: (instructions) => (seen.push(instructions), true) });
  try {
    assert.deepEqual(await call('conv:compact', { conversationId: 'c2' }), { ok: true });
    assert.deepEqual(await call('conv:compact', { conversationId: 'c2', instructions: '  keep the API notes  ' }), { ok: true });
    assert.deepEqual(await call('conv:compact', { conversationId: 'c2', instructions: '   ' }), { ok: true });
    await call('conv:compact', { conversationId: 'c2', instructions: 'x'.repeat(5000) });
    assert.deepEqual(seen.slice(0, 3), [undefined, 'keep the API notes', undefined]);
    assert.equal(seen[3].length, 2000);
    const bad = await call('conv:compact', { conversationId: 'c2', instructions: { evil: true } });
    assert.equal(bad.ok, false);
    assert.equal(seen.length, 4);
  } finally {
    conversations.delete('c2');
  }
});

test('reveal opens only a full path that exists', async () => {
  for (const target of [undefined, 42, 'relative/file.txt', path.join(data, 'missing.txt')]) {
    const r = await call('shell:reveal', { target });
    assert.equal(r.ok, false, String(target));
    assert.ok(r.error);
  }
  assert.deepEqual(revealed, []);
  const file = path.join(data, 'here.txt');
  fs.writeFileSync(file, 'x');
  assert.deepEqual(await call('shell:reveal', { target: file }), { ok: true });
  assert.deepEqual(revealed, [file]);
});

test('an unknown provider is a failure answer, not a throw', async () => {
  const r = await call('sessions:rename', { profileId: 'nope', sessionId: 's', title: 't' });
  assert.equal(r.ok, false);
  assert.match(r.error, /Unknown provider/);
});
