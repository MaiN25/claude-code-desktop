'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { connectorOf } = require('../src/main/sdk-shapes');
const { dialogExpiryMs, UNUSED_TOOLS } = require('../src/main/chat-options');
const { rateLimitOf, peerMessageOf, peerHoldOf } = require('../src/main/messages');

test('connector info leaves out anything that can hold a secret', () => {
  const c = connectorOf({
    name: 'jira',
    status: 'failed',
    error: 'boom',
    scope: 'user',
    serverInfo: { name: 'jira-mcp', version: '1.2.0' },
    tools: [{}, {}],
    config: { type: 'http', url: 'https://u:p@mcp.example.com/v1?token=abc#x', headers: { Authorization: 'Bearer s3cret' } },
  });
  assert.equal(c.address, 'https://mcp.example.com/v1');
  assert.equal(c.toolCount, 2);
  assert.equal(c.version, '1.2.0');
  assert.ok(!JSON.stringify(c).includes('s3cret'));
  assert.ok(!JSON.stringify(c).includes('abc'));
  const stdio = connectorOf({ name: 'x', status: 'connected', config: { command: '/usr/local/bin/x-mcp', env: { KEY: 'k' } } });
  assert.equal(stdio.type, 'stdio');
  assert.equal(stdio.address, 'x-mcp');
  assert.ok(!JSON.stringify(stdio).includes('"k"'));
});

test('rate-limit info keeps the window, use and reset', () => {
  assert.deepEqual(rateLimitOf({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.82, resetsAt: 1700000000 }), {
    status: 'allowed_warning',
    type: 'five_hour',
    utilization: 0.82,
    resetsAt: 1700000000,
    usingOverage: false,
    overageStatus: null,
    overageResetsAt: null,
  });
  assert.equal(rateLimitOf(undefined).status, 'allowed');
});

test('a message from another session becomes a peer-message event', () => {
  const ev = peerMessageOf({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: '<cross-session-message from="x">hi</cross-session-message>' }] },
    origin: { kind: 'peer', from: 'x', name: 'worker-3', fromSession: 'local_abc', body: 'hi there' },
  });
  assert.deepEqual(ev, { kind: 'peer-message', text: 'hi there', name: 'worker-3', fromSession: 'local_abc', lane: null });
});

test('a peer message without a body falls back to its text, envelope stripped', () => {
  const ev = peerMessageOf({
    type: 'user',
    message: { role: 'user', content: '<cross-session-message from="x" from-session="s">\nplease check\n</cross-session-message>' },
    origin: { kind: 'peer', from: 'x' },
  });
  assert.equal(ev.text, 'please check');
  assert.equal(ev.name, null);
  assert.equal(ev.fromSession, null);
});

test('subagent hand-backs, human input and tool results are not peer messages', () => {
  assert.equal(peerMessageOf({ type: 'user', message: { content: 'done' }, origin: { kind: 'peer', from: 'a', senderTaskId: 't1', body: 'done' } }), null);
  assert.equal(peerMessageOf({ type: 'user', message: { content: 'hi' }, origin: { kind: 'human' } }), null);
  assert.equal(peerMessageOf({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } }), null);
  assert.equal(peerMessageOf({ type: 'assistant', origin: { kind: 'peer', from: 'a' } }), null);
});

test('chats keep the tools that message other sessions', () => {
  assert.ok(!UNUSED_TOOLS.includes('SendMessage'));
  assert.ok(!UNUSED_TOOLS.includes('ListAgents'));
});

// Frames as Claude Code 2.1.341 sent them for a message held on mismatched permission modes.
const HELD = {
  type: 'system',
  subtype: 'peer_message_hold',
  state: 'held',
  lane: 'stdin',
  from: 'uds:/tmp/fake.sock',
  from_name: 'Other chat',
  cause: 'mode-mismatch',
  hold_id: 'f4923f9d',
  can_deliver: true,
  always_scope: 'anyone',
  session_class: 'prompting',
  preview: {
    text: '<cross-session-message from="uds:/tmp/fake.sock" from-session="local_abc" from-name="Other chat" from-mode="bypass">\nHello <b>bold</b>\n</cross-session-message>',
    total_chars: 160,
    other_blocks: 0,
    is_whole: true,
  },
  uuid: 'u1',
  session_id: 's1',
  written_at: '2026-12-13T21:59:00.000Z',
};

test('a held peer message becomes a peer-hold event with its sender and words', () => {
  const ev = peerHoldOf(HELD, { expiryMs: 300_000 });
  assert.deepEqual(ev, {
    kind: 'peer-hold',
    holdId: 'f4923f9d',
    name: 'Other chat',
    from: 'uds:/tmp/fake.sock',
    fromSession: 'local_abc',
    preview: 'Hello <b>bold</b>',
    previewCut: false,
    otherBlocks: 0,
    canDeliver: true,
    cause: 'mode-mismatch',
    expiresAt: Date.parse('2026-12-13T21:59:00.000Z') + 300_000,
    lane: null,
  });
});

test('a hold with no deadline, no preview or a setting behind it says so', () => {
  assert.equal(peerHoldOf(HELD, { expiryMs: null }).expiresAt, null);
  const bare = peerHoldOf({ ...HELD, preview: undefined, from_name: undefined });
  assert.equal(bare.preview, null);
  assert.equal(bare.name, null);
  assert.equal(bare.fromSession, null);
  const setting = peerHoldOf({ ...HELD, cause: 'explicit-setting', can_deliver: false }, { expiryMs: 300_000 });
  assert.equal(setting.canDeliver, false);
  assert.equal(setting.expiresAt, null);
  assert.equal(peerHoldOf({ ...HELD, preview: { ...HELD.preview, is_whole: false } }).previewCut, true);
});

test('a released or dropped hold settles with its outcome', () => {
  const base = { type: 'system', subtype: 'peer_message_hold', hold_id: 'h1', lane: 'stdin', from: 'x' };
  assert.deepEqual(peerHoldOf({ ...base, state: 'released' }), { kind: 'peer-hold-settled', holdId: 'h1', outcome: 'delivered' });
  for (const outcome of ['expired', 'denied', 'refused', 'dropped', 'discarded']) {
    assert.deepEqual(peerHoldOf({ ...base, state: 'dropped', outcome }), { kind: 'peer-hold-settled', holdId: 'h1', outcome });
  }
  assert.equal(peerHoldOf({ ...base, state: 'dropped' }).outcome, 'dropped');
});

test('other frames, and holds without a handle, are not peer holds', () => {
  assert.equal(peerHoldOf({ ...HELD, hold_id: undefined }), null);
  assert.equal(peerHoldOf({ ...HELD, subtype: 'status' }), null);
  assert.equal(peerHoldOf({ ...HELD, state: 'later' }), null);
  assert.equal(peerHoldOf(null), null);
});

test('the hold deadline comes from the env, then the setting', () => {
  assert.equal(dialogExpiryMs('4000', '10m'), 4000);
  assert.equal(dialogExpiryMs('0', '10m'), null);
  assert.equal(dialogExpiryMs(undefined, '60s'), 60_000);
  assert.equal(dialogExpiryMs('', '5m'), 300_000);
  assert.equal(dialogExpiryMs(undefined, 'never'), null);
  assert.equal(dialogExpiryMs(undefined, undefined), undefined);
  assert.equal(dialogExpiryMs(undefined, 'soon'), undefined);
});

test('compact adds the user\'s instructions after the app\'s steering', () => {
  const { Conversation } = require('../src/main/runner');
  const textOf = (instructions) => {
    const c = new Conversation({ profileId: 'x', cwd: __dirname, emit() {} });
    c.compact(instructions);
    return c.queue.items[0].message.content[0].text;
  };
  const plain = textOf();
  assert.match(plain, /^\/compact Keep: /);
  assert.doesNotMatch(plain, /Also:/);
  assert.equal(textOf('   '), plain);
  assert.ok(textOf('  keep the API notes ').endsWith('. Also: keep the API notes'));
  assert.equal(textOf('y'.repeat(5000)).length, plain.length + ' Also: '.length + 2000);
});

test('carried settings drop what the project or local settings already set', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { withoutProjectOverrides } = require('../src/main/chat-options');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-proj-'));
  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ outputStyle: 'x', env: { A: '1' } }));
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: {} }));
  const carried = { outputStyle: 'y', statusLine: { type: 'command' }, attribution: { commit: '' }, permissions: { allow: ['a'] }, env: { A: '2', B: '3' } };
  assert.deepEqual(withoutProjectOverrides(carried, cwd), { attribution: { commit: '' }, permissions: { allow: ['a'] }, env: { B: '3' } });
  assert.equal(withoutProjectOverrides(carried, null), carried);
});

test('a chat starts with its own output style, which beats the project and user ones', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { flagSettings } = require('../src/main/chat-options');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-style-'));
  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ outputStyle: 'project' }));
  const carried = { outputStyle: 'user', permissions: { allow: ['a'] } };
  // No pick: the project still wins over the carried style, as before.
  assert.equal('outputStyle' in flagSettings({ cwd }, carried), false);
  assert.equal(flagSettings({ cwd: null }, carried).outputStyle, 'user');
  // A pick is merged in beside the other flag settings.
  const picked = flagSettings({ cwd, outputStyle: 'Learning' }, carried);
  assert.equal(picked.outputStyle, 'Learning');
  assert.deepEqual(picked.permissions, { allow: ['a'] });
  assert.equal(typeof picked.bashOutputMaxChars, 'number');
  assert.equal(flagSettings({ cwd: null, outputStyle: 'Learning' }, undefined).outputStyle, 'Learning');
});
