'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/renderer/pending-chats');

const disk = (sessionId, lastModified) => ({ profileId: 'p', sessionId, title: 't', lastModified });
const row = (over = {}) =>
  P.makeRow({ profileId: 'p', conversationId: 'c1', text: '  fix the\n bug  ', cwd: '/x', now: 1000, ...over });

test('a sent chat gets a row titled by its first prompt, keyed until its id is known', () => {
  const r = row();
  assert.equal(r.sessionId, 'pending-c1');
  assert.equal(r.title, 'fix the bug');
  assert.equal(r.lastModified, 1000);
  assert.ok(P.isPending(r));
});

test('an empty message falls back to Untitled', () => {
  assert.equal(row({ text: '  ' }).title, 'Untitled');
});

test('the row shows at the top of the listing while no file exists', () => {
  const out = P.merge([disk('a', 500)], [row()], 2000);
  assert.deepEqual(out.sessions.map((s) => s.sessionId), ['pending-c1', 'a']);
  assert.equal(out.pending.length, 1);
});

test('the disk row replaces it once the id is adopted: no duplicate', () => {
  const pending = [row()];
  P.adoptSessionId(pending, 'c1', 'real');
  const out = P.merge([disk('real', 1500), disk('a', 500)], pending, 2000);
  assert.deepEqual(out.sessions.map((s) => s.sessionId), ['real', 'a']);
  assert.equal(out.pending.length, 0);
});

test('a row whose id is known but file is not yet written stays', () => {
  const pending = [row({ sessionId: 'real' })];
  const out = P.merge([disk('a', 500)], pending, 2000);
  assert.deepEqual(out.sessions.map((s) => s.sessionId), ['real', 'a']);
});

test('a chat that never wrote a file is dropped after the hold', () => {
  const out = P.merge([disk('a', 500)], [row()], 1000 + P.HOLD_MS);
  assert.deepEqual(out.sessions.map((s) => s.sessionId), ['a']);
  assert.equal(out.pending.length, 0);
});

test('adopting an id touches only that conversation', () => {
  const pending = [row(), row({ conversationId: 'c2' })];
  P.adoptSessionId(pending, 'c2', 'r2');
  assert.deepEqual(pending.map((r) => r.sessionId), ['pending-c1', 'r2']);
});
