'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { withLiveChats, titleFor } = require('../src/renderer/pending-chats');

const disk = (sessionId, lastModified, profileId = 'p') => ({ profileId, sessionId, title: 't', lastModified });
const live = (over = {}) => ({ profileId: 'p', conversationId: 'c1', sessionId: null, text: '  fix the\n bug ', at: 1000, cwd: '/x', ...over });
const ids = (list) => list.map((s) => s.sessionId);

test('a sent chat with no id yet gets a row titled by its first prompt', () => {
  const out = withLiveChats([disk('a', 500)], [live()]);
  assert.deepEqual(ids(out), ['pending-c1', 'a']);
  assert.equal(out[0].title, 'fix the bug');
  assert.ok(out[0].synthetic);
  assert.equal(out[0].conversationId, 'c1');
});

test('a chat with its id but no file yet gets a row under the real id', () => {
  assert.deepEqual(ids(withLiveChats([disk('a', 500)], [live({ sessionId: 'real' })])), ['real', 'a']);
});

test('once the listing has the id there is no second row', () => {
  const out = withLiveChats([disk('real', 1500), disk('a', 500)], [live({ sessionId: 'real' })]);
  assert.deepEqual(ids(out), ['real', 'a']);
  assert.ok(!out.some((s) => s.synthetic));
});

test('matches on the id alone: a listing under another provider sharing the folder still counts', () => {
  const out = withLiveChats([disk('real', 1500, 'first')], [live({ sessionId: 'real', profileId: 'second' })]);
  assert.deepEqual(ids(out), ['real']);
});

test('no live chats leaves the listing as it was', () => {
  const listed = [disk('a', 500)];
  assert.equal(withLiveChats(listed, []), listed);
});

test('every live chat, current or parked, gets its own row', () => {
  const out = withLiveChats([], [live(), live({ conversationId: 'c2', at: 2000 })]);
  assert.deepEqual(ids(out), ['pending-c2', 'pending-c1']);
});

test('an empty message falls back to Untitled', () => {
  assert.equal(titleFor('  '), 'Untitled');
});
