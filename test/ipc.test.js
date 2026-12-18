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

const { guarded, fail, str, maybeStr, oneOf, NOT_RUNNING } = require('../src/main/ipc/common');
const { ProfileError } = require('../src/main/profiles-store');

const conversations = new Map();
const sent = [];
const context = { conversations, send: (channel, payload) => sent.push([channel, payload]), window: () => null };
for (const area of ['app', 'providers', 'sessions', 'conv', 'housekeeping', 'config', 'permissions', 'claude-settings']) require(`../src/main/ipc/${area}`).register(context);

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
    send: (text, attachments) => (calls.push([text, attachments]), { uuid: 'uuid-1', images: [] }),
    respondToPermission: () => false,
  });
  try {
    assert.deepEqual(await call('conv:send', { conversationId: 'c1', text: 'hi', attachments: ['/a.png', 7] }), { ok: true, uuid: 'uuid-1', images: [] });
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
  conversations.set('c2', { compact: (instructions) => (seen.push(instructions), { ok: true }) });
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

test('the permissions sheet writes only user and local settings', async () => {
  for (const scope of ['project', 'managed', 'flag', undefined]) {
    const r = await call('permissions:change', { profileId: '~', scope, op: 'add', list: 'allow', rule: 'Read' });
    assert.equal(r.ok, false);
    assert.match(r.error, /Only your user settings/);
  }
  const unknown = await call('permissions:change', { profileId: 'nope', scope: 'user', op: 'add', list: 'allow', rule: 'Read' });
  assert.deepEqual(unknown, { ok: false, error: 'Unknown provider "nope".' });
  const noFolder = await call('permissions:change', { profileId: '~', scope: 'local', op: 'add', list: 'allow', rule: 'Read', cwd: 'relative' });
  assert.match(noFolder.error, /Open a folder/);
});

test('the Claude Code settings sheet refuses keys outside its allowlist', async () => {
  for (const key of ['env', 'apiKeyHelper', 'permissions', 'hooks', undefined]) {
    const r = await call('claude-settings:set', { profileId: '~', key, value: 'x' });
    assert.equal(r.ok, false);
    assert.match(r.error, /cannot be changed here/);
  }
  const bad = await call('claude-settings:set', { profileId: '~', key: 'cleanupPeriodDays', value: -5 });
  assert.match(bad.error, /whole number of days/);
  const unknown = await call('claude-settings:set', { profileId: 'nope', key: 'model', value: 'opus' });
  assert.deepEqual(unknown, { ok: false, error: 'Unknown provider "nope".' });
});

test('the input checks take short text and listed values only', () => {
  assert.equal(str('abc'), 'abc');
  assert.equal(str(''), '');
  assert.equal(str('x'.repeat(201)), undefined);
  assert.equal(str('x'.repeat(201), 300), 'x'.repeat(201));
  for (const bad of [undefined, null, 7, {}, ['a']]) assert.equal(str(bad), undefined);
  assert.equal(maybeStr(undefined), true);
  assert.equal(maybeStr(null), true);
  assert.equal(maybeStr(''), true);
  assert.equal(maybeStr('x'.repeat(41), 40), false);
  assert.equal(maybeStr(3), false);
  assert.equal(oneOf('plan', ['default', 'plan']), 'plan');
  assert.equal(oneOf('evil', ['default', 'plan']), undefined);
  assert.equal(oneOf(undefined, ['default']), undefined);
});

test('chat handlers refuse ids, modes and decisions the renderer should not send', async () => {
  const modes = [];
  conversations.set('c3', {
    setPermissionMode: (mode) => (modes.push(mode), { ok: true }),
    setModelAndEffort: () => ({ ok: true }),
    respondToPermission: () => true,
  });
  try {
    assert.deepEqual(await call('conv:permission-mode', { conversationId: 'c3', mode: 'acceptEdits' }), { ok: true });
    for (const mode of ['yolo', 3, undefined]) assert.equal((await call('conv:permission-mode', { conversationId: 'c3', mode })).ok, false);
    assert.deepEqual(modes, ['acceptEdits']);
    assert.equal((await call('conv:start', { profileId: 'x', permissionMode: 'yolo' })).ok, false);
    assert.equal((await call('conv:start', { profileId: 42 })).ok, false);
    assert.deepEqual(await call('conv:model', { conversationId: 'c3', model: null, effort: 'high' }), { ok: true });
    assert.equal((await call('conv:model', { conversationId: 'c3', model: { evil: 1 } })).ok, false);
    assert.equal((await call('conv:permission', { conversationId: 'c3', requestId: 'r', decision: 'whatever' })).ok, false);
    assert.deepEqual(await call('conv:permission', { conversationId: 'c3', requestId: 'r', decision: 'deny' }), { ok: true });
  } finally {
    conversations.delete('c3');
  }
  for (const [channel, payload] of [
    ['sessions:rename', { profileId: 'p', sessionId: 's', title: '' }],
    ['sessions:rename', { profileId: 'p', sessionId: 's', title: 'x'.repeat(1001) }],
    ['sessions:rename', { profileId: 'p', sessionId: { a: 1 }, title: 't' }],
    ['sessions:locate', { profileId: 'p', sessionId: 's', role: 'system', text: 'hi' }],
    ['sessions:locate', { profileId: 'p', sessionId: 's', role: 'user', text: 5 }],
    ['sessions:delete', { profileId: 'p' }],
    ['sessions:archive', { profileId: 'p' }],
    ['sessions:subagent-transcript', { profileId: 'p', sessionId: 's' }],
    ['sessions:fork', { profileId: 'p', sessionId: 's', upTo: 7 }],
  ]) {
    const r = await call(channel, payload);
    assert.equal(r.ok, false, `${channel} ${JSON.stringify(payload).slice(0, 80)}`);
    assert.doesNotMatch(r.error, /Unknown provider/, channel);
  }
});

test('always-ask and output-style channels check their input before the chat sees it', async () => {
  const seen = [];
  conversations.set('c3', {
    setMcpAlwaysAsk: (name, ask) => (seen.push(['ask', name, ask]), { ok: true }),
    setOutputStyle: (name) => (seen.push(['style', name]), { ok: true, applied: 'now' }),
  });
  try {
    for (const payload of [{}, { name: 7, ask: true }, { name: 'a', ask: 'yes' }, { name: 'a' }]) {
      assert.equal((await call('conv:mcp-always-ask', { conversationId: 'c3', ...payload })).ok, false);
    }
    assert.equal((await call('conv:output-style', { conversationId: 'c3', name: '' })).ok, false);
    assert.equal((await call('conv:output-style', { conversationId: 'c3', name: 'x'.repeat(300) })).ok, false);
    assert.equal((await call('conv:output-style', { conversationId: 'c3', name: { a: 1 } })).ok, false);
    assert.deepEqual(seen, []);
    assert.deepEqual(await call('conv:mcp-always-ask', { conversationId: 'c3', name: 'a', ask: true }), { ok: true });
    assert.deepEqual(await call('conv:output-style', { conversationId: 'c3', name: 'Explanatory' }), { ok: true, applied: 'now' });
    assert.deepEqual(seen, [['ask', 'a', true], ['style', 'Explanatory']]);
  } finally {
    conversations.delete('c3');
  }
});

test('attach:save-image checks type and size, then saves a private pasted-*.ext file', async () => {
  const save = (p) => call('attach:save-image', p);
  const png = new Uint8Array([137, 80, 78, 71]).buffer;
  const ok = await save({ bytes: png, type: 'image/png' });
  assert.equal(ok.ok, true);
  assert.match(path.basename(ok.path), /^pasted-\d+\.png$/);
  assert.equal(fs.statSync(ok.path).mode & 0o777, 0o600);
  assert.equal((await save({ bytes: png, type: 'image/svg+xml' })).ok, false);
  assert.equal((await save({ bytes: 'nope', type: 'image/png' })).ok, false);
  assert.equal((await save({ bytes: new ArrayBuffer(0), type: 'image/png' })).ok, false);
  assert.equal((await save({ bytes: new ArrayBuffer(20 * 1024 * 1024 + 1), type: 'image/gif' })).ok, false);
});

test("the settings sheet pick lists answer for ~ and refuse an unknown provider", async () => {
  const ok = await call("claude-settings:choices", { profileId: "~" });
  assert.equal(ok.ok, true);
  assert.ok(ok.models.some((m) => m.value === "opus"));
  assert.deepEqual(ok.styles.builtIn, ["default", "Explanatory", "Learning"]);
  assert.equal((await call("claude-settings:choices", { profileId: "nope" })).ok, false);
});
