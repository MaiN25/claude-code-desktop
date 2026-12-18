'use strict';
/*
 * Every event kind the main process sends on conv:event has a handler in
 * boot.js CONVERSATION_EVENTS, and every handler is for a kind that is sent.
 * boot.js needs a DOM, so this reads both sides as text.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function emittedKinds() {
  const kinds = new Set();
  // runner.js, chat-cards.js and chat-options.js emit; messages.js translates SDK messages into events (where it exists).
  for (const file of ['src/main/runner.js', 'src/main/chat-cards.js', 'src/main/chat-options.js', 'src/main/messages.js', 'src/main/sub-chats.js', 'src/main/ipc/conv.js']) {
    if (!fs.existsSync(path.join(__dirname, '..', file))) continue;
    // `origin: { kind: 'human' }` stamps an SDK message, not an event.
    for (const m of read(file).matchAll(/(?<!origin: \{ )kind: '([a-z-]+)'/g)) kinds.add(m[1]);
  }
  return kinds;
}

function handledKinds() {
  const src = read('src/renderer/boot.js');
  const body = src.slice(src.indexOf('const CONVERSATION_EVENTS = {'), src.indexOf('\n};', src.indexOf('const CONVERSATION_EVENTS = {')));
  return new Set([...body.matchAll(/^ {2}'?([a-z-]+)'?:/gm)].map((m) => m[1]));
}

test('every emitted event kind has a handler, and every handler an emitted kind', () => {
  const emitted = emittedKinds();
  const handled = handledKinds();
  assert.ok(emitted.size > 20 && handled.size > 20, 'both lists were found');
  assert.deepEqual([...emitted].filter((k) => !handled.has(k)), [], 'kinds with no handler in boot.js');
  assert.deepEqual([...handled].filter((k) => !emitted.has(k)), [], 'handlers for kinds nothing sends');
});
