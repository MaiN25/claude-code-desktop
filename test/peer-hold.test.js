'use strict';
/*
 * Answering a held peer message: conv:peer-hold checks the renderer's input,
 * and Conversation.decideHeldPeer maps it onto the SDK's internal call, which
 * older SDKs do not have.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-peer-hold-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

const handlers = new Map();
const fakeElectron = { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } };
const load = Module._load;
Module._load = function loadWithFakeElectron(request, ...rest) {
  return request === 'electron' ? fakeElectron : load.call(this, request, ...rest);
};

const { Conversation } = require('../src/main/runner');
const { NOT_RUNNING } = require('../src/main/ipc/common');

const conversations = new Map();
require('../src/main/ipc/conv').register({ conversations, send() {} });
const call = (payload) => handlers.get('conv:peer-hold')(null, payload);

function chatWith(query) {
  const c = new Conversation({ profileId: 'ai', cwd: data, emit() {} });
  c.query = query;
  return c;
}

test('deliver and deny reach the CLI as deliver and drop', async () => {
  const seen = [];
  const c = chatWith({ decideHeldPeerMessage: async (req) => (seen.push(req), { outcome: req.decision === 'deliver' ? 'delivered' : 'denied' }) });
  assert.deepEqual(await c.decideHeldPeer('h1', 'deliver'), { ok: true, outcome: 'delivered' });
  assert.deepEqual(await c.decideHeldPeer('h2', 'deny'), { ok: true, outcome: 'denied' });
  assert.deepEqual(seen, [{ hold_id: 'h1', decision: 'deliver' }, { hold_id: 'h2', decision: 'drop' }]);
});

test('an SDK without the call, or one that fails, is a failure answer', async () => {
  const old = await chatWith({}).decideHeldPeer('h1', 'deliver');
  assert.equal(old.ok, false);
  assert.match(old.error, /cannot answer held messages/);
  const broken = await chatWith({ decideHeldPeerMessage: async () => { throw new Error('Invalid decide_held_peer_message: check hold_id'); } }).decideHeldPeer('h1', 'deny');
  assert.deepEqual(broken, { ok: false, error: 'Invalid decide_held_peer_message: check hold_id' });
});

test('conv:peer-hold checks the hold id and decision before asking the chat', async () => {
  const asked = [];
  conversations.set('c1', { decideHeldPeer: async (holdId, decision) => (asked.push([holdId, decision]), { ok: true, outcome: 'gone' }) });
  try {
    assert.deepEqual(await call({ conversationId: 'gone', holdId: 'h', decision: 'deliver' }), { ok: false, error: NOT_RUNNING });
    for (const bad of [{}, { holdId: 7, decision: 'deliver' }, { holdId: '', decision: 'deliver' }, { holdId: 'x'.repeat(201), decision: 'deny' }]) {
      assert.equal((await call({ conversationId: 'c1', ...bad })).ok, false, JSON.stringify(bad).slice(0, 60));
    }
    for (const decision of [undefined, 'drop', 'always', 'DELIVER']) {
      assert.equal((await call({ conversationId: 'c1', holdId: 'h', decision })).ok, false, String(decision));
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(await call({ conversationId: 'c1', holdId: 'h', decision: 'deny' }), { ok: true, outcome: 'gone' });
    assert.deepEqual(asked, [['h', 'deny']]);
  } finally {
    conversations.delete('c1');
  }
});
