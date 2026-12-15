'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A home of its own, so the stores found are the fake ones below, on every OS.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-chats-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = path.join(home, '.config');
process.env.APPDATA = path.join(home, 'AppData', 'Roaming');

const support = require('../src/main/platform').appDataRoot();
const workspace = path.join(support, 'Claude', 'claude-code-sessions', 'acct', 'ws');
fs.mkdirSync(workspace, { recursive: true });
const writeRecord = (name, record) => fs.writeFileSync(path.join(workspace, `${name}.json`), JSON.stringify(record));
writeRecord('local_a', { cliSessionId: 'leg-2', priorCliSessionIds: ['leg-1'], cwd: '/work' });

const chats = require('../src/main/chats');

/** How many store records `fn` reads from disk. */
function recordReads(fn) {
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (file, ...rest) => {
    if (String(file).startsWith(workspace)) reads += 1;
    return original(file, ...rest);
  };
  try {
    fn();
  } finally {
    fs.readFileSync = original;
  }
  return reads;
}

test('the stores are read once, then kept until a change is reported', () => {
  let first;
  assert.equal(recordReads(() => (first = chats.readChats())), 1);
  assert.equal(first.legOf.get('leg-1'), 'leg-2');
  assert.equal(first.records.get(path.join(workspace, 'local_a.json')), 'leg-2');

  let second;
  assert.equal(recordReads(() => (second = chats.readChats())), 0, 'a second call does not re-read');
  assert.equal(second, first);

  writeRecord('local_b', { cliSessionId: 'other' });
  chats.invalidate();
  let third;
  assert.equal(recordReads(() => (third = chats.readChats())), 2);
  assert.ok(third.meta.has('other'));
});

test('stores named by the caller are read now, past the cache', () => {
  chats.readChats();
  const store = path.dirname(path.dirname(workspace));
  assert.equal(recordReads(() => chats.readChats({ stores: [store] })), 2);
});
