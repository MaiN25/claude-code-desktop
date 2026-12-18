'use strict';
/*
 * Stopping one task: conv:stop-task checks the renderer's input, and
 * Conversation.stopTask maps it onto the SDK's stopTask, answering
 * { ok, error } instead of throwing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-stop-task-'));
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
const call = (payload) => handlers.get('conv:stop-task')(null, payload);

function chatWith(query) {
  const c = new Conversation({ profileId: 'ai', cwd: data, emit() {} });
  c.query = query;
  return c;
}

test('stopTask passes the task id to the SDK', async () => {
  const seen = [];
  const c = chatWith({ stopTask: async (id) => void seen.push(id) });
  assert.deepEqual(await c.stopTask('t1'), { ok: true });
  assert.deepEqual(seen, ['t1']);
});

test('no query, an SDK without stopTask, or a failure is a failure answer', async () => {
  for (const query of [null, {}]) {
    const r = await chatWith(query).stopTask('t1');
    assert.equal(r.ok, false);
    assert.match(r.error, /cannot stop/);
  }
  const broken = await chatWith({ stopTask: async () => { throw new Error('No task t1'); } }).stopTask('t1');
  assert.deepEqual(broken, { ok: false, error: 'No task t1' });
});

test('conv:stop-task checks the task id before asking the chat', async () => {
  const asked = [];
  conversations.set('c1', { stopTask: async (id) => (asked.push(id), { ok: true }) });
  try {
    assert.deepEqual(await call({ conversationId: 'gone', taskId: 't' }), { ok: false, error: NOT_RUNNING });
    for (const bad of [{}, { taskId: 7 }, { taskId: '' }, { taskId: 'x'.repeat(201) }, { taskId: ['t'] }]) {
      assert.equal((await call({ conversationId: 'c1', ...bad })).ok, false, JSON.stringify(bad).slice(0, 60));
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(await call({ conversationId: 'c1', taskId: 't9' }), { ok: true });
    assert.deepEqual(asked, ['t9']);
  } finally {
    conversations.delete('c1');
  }
});
