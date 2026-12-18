'use strict';
/*
 * Conversation methods answer { ok, error } alike; start() after dispose()
 * opens no query; a permission asked with an aborted signal is denied at once.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-attempt-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

let queries = 0;
const stub = (name, exports) => {
  const file = require.resolve(`../src/main/${name}`);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('sdk', { loadSdk: async () => ({ query: () => (queries++, {}), createSdkMcpServer: () => ({}), tool: () => ({}) }) });
const profiles = require('../src/main/profiles');
stub('profiles', {
  ...profiles,
  resolveProfile: () => ({ env: {}, extraArgs: {}, settings: {}, mcpServers: {}, plugins: [], warnings: [], profile: { id: 'p', configDir: data } }),
});

const { Conversation } = require('../src/main/runner');
const { ChatCards } = require('../src/main/chat-cards');

const chat = (query) => {
  const c = new Conversation({ profileId: 'p', cwd: data, emit() {} });
  if (query) c.query = query;
  return c;
};

test('start() after dispose() throws and opens no query', async () => {
  const c = chat();
  const starting = c.start();
  c.dispose();
  await assert.rejects(starting, /has been closed/);
  assert.equal(queries, 0);
  assert.equal(c.query, null);
});

test('without a query every method answers not attached the same way', async () => {
  const c = chat();
  const expected = { ok: false, error: 'This chat is not attached.' };
  assert.deepEqual(await c.setModelAndEffort({ model: 'x' }), expected);
  assert.deepEqual(await c.toggleMcp('a', true), expected);
  assert.deepEqual(await c.rewindFiles('u1'), expected);
  assert.deepEqual(await c.getContextUsage(), expected);
  assert.deepEqual(await c.reconnectMcp('a'), expected);
});

test('methods answer ok with their data, or ok:false with the error', async () => {
  const c = chat({
    setModel: async () => {},
    applyFlagSettings: async () => {},
    toggleMcpServer: async () => {
      throw new Error('boom');
    },
    rewindFiles: async (id, { dryRun }) => ({ canRewind: true, filesChanged: [id], dryRun }),
    getContextUsage: async () => ({ maxTokens: 1000, totalTokens: 250 }),
  });
  assert.deepEqual(await c.setModelAndEffort({ model: 'm', effort: 'high' }), { ok: true });
  assert.deepEqual(await c.toggleMcp('a', true), { ok: false, error: 'boom' });
  assert.deepEqual(await c.rewindFiles('u1', { dryRun: true }), { ok: true, canRewind: true, filesChanged: ['u1'], dryRun: true });
  assert.deepEqual(await c.getContextUsage(), { ok: true, usage: { maxTokens: 1000, totalTokens: 250 } });
  assert.deepEqual(c.context, { window: 1000, used: 250 });
  assert.deepEqual(c.compact('x'), { ok: true });
  c.dispose();
  assert.equal(c.compact().ok, false);
});

test('a rewind that throws is ok:false', async () => {
  const c = chat({
    rewindFiles: async () => {
      throw new Error('no checkpoint');
    },
  });
  assert.deepEqual(await c.rewindFiles('u1'), { ok: false, error: 'no checkpoint' });
});

test('a permission asked with an aborted signal is denied at once', async () => {
  const events = [];
  const cards = new ChatCards((e) => events.push(e));
  const ctl = new AbortController();
  ctl.abort();
  const answer = await cards.askPermission('Bash', { command: 'ls' }, { signal: ctl.signal });
  assert.equal(answer.behavior, 'deny');
  assert.equal(events.length, 0);
  assert.equal(cards.permissions.size, 0);
});
