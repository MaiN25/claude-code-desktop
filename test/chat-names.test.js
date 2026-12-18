'use strict';
/*
 * One name per chat: when a chat is named automatically, and that a name the
 * person chose always wins over an automatic one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-names-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

const { nameChosen, autoNamePlan, autoName, onChatEvent, renameChat, HISTORY_AT_ONCE } = require('../src/main/chat-names');

test('a custom title is the person\'s choice unless it is the name the app gave', () => {
  assert.equal(nameChosen({}), false);
  assert.equal(nameChosen({ customTitle: 'Fix the login bug' }), true);
  assert.equal(nameChosen({ customTitle: 'Login fix', note: { autoTitle: 'Login fix' } }), false);
  assert.equal(nameChosen({ customTitle: 'My name', note: { autoTitle: 'Login fix' } }), true);
  assert.equal(nameChosen({ note: { userNamed: true } }), true);
  // Claude Code's own record of a person's rename wins too.
  assert.equal(nameChosen({ liveSource: 'user' }), true);
  assert.equal(nameChosen({ liveSource: 'hook' }), false);
  assert.equal(nameChosen({ liveSource: 'auto' }), false);
});

test('an unnamed chat is titled; a named one, a chosen one or the setting off is left alone', () => {
  assert.deepEqual(autoNamePlan({}), { action: 'generate' });
  assert.deepEqual(autoNamePlan({ autoTitles: true }), { action: 'generate' });
  assert.equal(autoNamePlan({ autoTitles: false }).why, 'off');
  assert.equal(autoNamePlan({ customTitle: 'Mine' }).why, 'chosen');
  assert.equal(autoNamePlan({ liveSource: 'user' }).why, 'chosen');
  assert.equal(autoNamePlan({ note: { userNamed: true, title: 'AI title' } }).why, 'chosen');
  assert.equal(autoNamePlan({ customTitle: 'Auto', note: { autoTitle: 'Auto' } }).why, 'named');
  // The background titler's title costs nothing to apply.
  assert.deepEqual(autoNamePlan({ note: { title: 'Cat party plan' } }), { action: 'reuse', title: 'Cat party plan' });
  // A recent failure is not paid for again; an old one is.
  const now = Date.now();
  assert.equal(autoNamePlan({ note: { titleFailedAt: now - 1000 }, now }).why, 'failed');
  assert.deepEqual(autoNamePlan({ note: { titleFailedAt: now - 2 * 24 * 3600 * 1000 }, now }), { action: 'generate' });
});

/** A running chat stand-in that records renames like Conversation.rename. */
function fakeConv(over = {}) {
  const renames = [];
  return {
    profileId: 'p',
    sessionId: 's1',
    pid: 42,
    disposed: false,
    userNamed: false,
    renames,
    async rename(title, source) {
      if (source === 'host') this.userNamed = true;
      else if (this.userNamed) return { ok: false };
      renames.push([title, source]);
      return { ok: true };
    },
    ...over,
  };
}

function fakeDeps(over = {}) {
  const saved = [];
  const store = {};
  return {
    saved,
    store,
    prefs: () => ({}),
    note: (key) => store[key],
    saveNote: (key, note) => {
      saved.push([key, note]);
      store[key] = { ...store[key], ...note };
    },
    customTitle: async () => null,
    liveSource: () => 'derived',
    titleOne: async () => ({ title: 'Cat party plan', summary: 's', costUsd: 0.001 }),
    titlingCount: () => 0,
    ...over,
  };
}

test('after a reply, an unnamed chat gets one automatic name in both places', async () => {
  const conv = fakeConv();
  const deps = fakeDeps();
  const sent = [];
  const title = await autoName(conv, { send: (...a) => sent.push(a), deps });
  assert.equal(title, 'Cat party plan');
  assert.deepEqual(conv.renames, [['Cat party plan', 'model']]);
  assert.deepEqual(deps.saved, [['p:s1', { title: 'Cat party plan', autoTitle: 'Cat party plan' }]]);
  assert.deepEqual(sent.map((a) => a[0]), ['spend', 'sessions:changed']);
});

test('the person\'s name is never replaced: before, during or after titling', async () => {
  // Renamed in the sidebar before the reply ended.
  let conv = fakeConv();
  await conv.rename('Mine', 'host');
  assert.equal(await autoName(conv, { send() {}, deps: fakeDeps() }), null);
  assert.deepEqual(conv.renames, [['Mine', 'host']]);

  // Named in a terminal: Claude Code says 'user'.
  conv = fakeConv();
  assert.equal(await autoName(conv, { send() {}, deps: fakeDeps({ liveSource: () => 'user' }) }), null);
  assert.deepEqual(conv.renames, []);

  // Renamed while the helper was writing the title.
  conv = fakeConv();
  const deps = fakeDeps({
    titleOne: async () => {
      deps.saveNote('p:s1', { userNamed: true });
      return { title: 'Too late', costUsd: 0 };
    },
  });
  assert.equal(await autoName(conv, { send() {}, deps }), null);
  assert.deepEqual(conv.renames, []);
});

test('the setting off gives no automatic name; a reused title costs no helper call', async () => {
  const off = fakeDeps({ prefs: () => ({ autoTitles: false }), titleOne: async () => assert.fail('no helper call') });
  assert.equal(await autoName(fakeConv(), { send() {}, deps: off }), null);

  const conv = fakeConv();
  const deps = fakeDeps({ titleOne: async () => assert.fail('no helper call') });
  deps.store['p:s1'] = { title: 'From the list', summary: 'x' };
  assert.equal(await autoName(conv, { send() {}, deps }), 'From the list');
  assert.deepEqual(conv.renames, [['From the list', 'model']]);
});

test('chats opened from history wait their turn when several are being titled', async () => {
  const conv = fakeConv({ resume: 's1' });
  const deps = fakeDeps({ titlingCount: () => HISTORY_AT_ONCE, titleOne: async () => assert.fail('no helper call') });
  assert.equal(await autoName(conv, { send() {}, deps }), 'later');
});

test('only the first reply that ends well starts naming, once per run', async () => {
  const conv = fakeConv();
  let calls = 0;
  const deps = fakeDeps({
    titleOne: async () => {
      calls += 1;
      return { title: 'T', costUsd: 0 };
    },
  });
  const opts = { send() {}, deps };
  onChatEvent(conv, { kind: 'delta' }, opts);
  onChatEvent(conv, { kind: 'turn-end', isError: true }, opts);
  onChatEvent(conv, { kind: 'turn-end' }, opts);
  onChatEvent(conv, { kind: 'turn-end' }, opts);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1);
  assert.deepEqual(conv.renames, [['T', 'model']]);
});

test('a sidebar rename of a running chat goes to Claude Code, and marks the name as the person\'s', async () => {
  const conv = fakeConv();
  const conversations = new Map([['c1', conv]]);
  const r = await renameChat({ conversations, profileId: 'p', sessionId: 's1', title: 'Mine' });
  assert.deepEqual(r, { live: true });
  assert.deepEqual(conv.renames, [['Mine', 'host']]);
  assert.equal(require('../src/main/notes').notes()['p:s1'].userNamed, true);
  // Afterwards no automatic name lands, even if one was on its way.
  assert.deepEqual(await conv.rename('Auto', 'model'), { ok: false });
});

test('Conversation.rename sends rename_session with who chose the name, and keeps the person\'s', async () => {
  const { Conversation } = require('../src/main/runner');
  const seen = [];
  const c = new Conversation({ profileId: 'ai', cwd: data, emit() {} });
  assert.equal((await c.rename('x')).ok, false, 'no query yet');
  c.query = { renameSession: async (...args) => void seen.push(args) };
  c.sessionId = 'sid';
  assert.deepEqual(await c.rename('Auto one', 'model'), { ok: true });
  assert.deepEqual(await c.rename('Mine', 'host'), { ok: true });
  assert.equal((await c.rename('Auto two', 'model')).ok, false);
  assert.deepEqual(seen, [['Auto one', 'sid', 'model'], ['Mine', 'sid', 'host']]);
  c.query = { renameSession: async () => { throw new Error('session_id is not the current session'); } };
  assert.deepEqual(await c.rename('Mine again', 'host'), { ok: false, error: 'session_id is not the current session' });
});

test('without the live rename in the SDK, the automatic name still reaches the transcript', async () => {
  const conv = fakeConv({ rename: async () => ({ ok: false, unsupported: true }) });
  const stored = [];
  const deps = fakeDeps({ renameStored: async (...a) => void stored.push(a) });
  assert.equal(await autoName(conv, { send() {}, deps }), 'Cat party plan');
  assert.deepEqual(stored, [['p', 's1', 'Cat party plan']]);
  const { Conversation } = require('../src/main/runner');
  const c = new Conversation({ profileId: 'ai', cwd: data, emit() {} });
  c.query = {};
  assert.equal((await c.rename('x', 'model')).unsupported, true);
});
