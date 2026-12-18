'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { collapseLegs, chainId } = require('../src/main/chats');

const s = (id, ms, extra = {}) => ({ profileId: 'ai', sessionId: id, title: 't', lastModified: ms, cwd: null, ...extra });
const legs = (pairs) => new Map(pairs);

test('chainId returns the id itself when nothing supersedes it', () => {
  assert.equal(chainId('a', legs([])), 'a');
});

test('chainId walks a chain of legs to the newest', () => {
  assert.equal(chainId('a', legs([['a', 'b'], ['b', 'c']])), 'c');
});

test('chainId survives a store that points two legs at each other', () => {
  assert.equal(chainId('a', legs([['a', 'b'], ['b', 'a']])), 'b');
});

test('chainId survives a self-referencing leg', () => {
  assert.equal(chainId('a', legs([['a', 'a']])), 'a');
});

test('chainId stops after the chain cap rather than spinning', () => {
  const pairs = [];
  for (let i = 0; i < 500; i += 1) pairs.push([`s${i}`, `s${i + 1}`]);
  const end = chainId('s0', legs(pairs));
  assert.match(end, /^s\d+$/);
  assert.notEqual(end, 's0');
});

test('legs of one chat collapse to a single row', () => {
  const out = collapseLegs([s('a', 1), s('b', 2), s('c', 3)], legs([['a', 'b'], ['b', 'c']]));
  assert.equal(out.length, 1);
  assert.equal(out[0].sessionId, 'c');
  assert.equal(out[0].legs, 3);
});

test('the surviving row is the newest leg, whatever order they arrive in', () => {
  const out = collapseLegs([s('c', 3), s('a', 1), s('b', 2)], legs([['a', 'c'], ['b', 'c']]));
  assert.equal(out[0].sessionId, 'c');
});

test('the row is the live leg the store names, not the largest one', () => {
  // An older leg can be bigger and still end days earlier.
  const out = collapseLegs(
    [s('old', 9, { fileSize: 10087 }), s('live', 10, { fileSize: 9929 })],
    legs([['old', 'live']]),
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].sessionId, 'live');
  assert.equal(out[0].legs, 2);
});

test('the live leg wins even when it arrives first and is smallest', () => {
  const out = collapseLegs(
    [s('live', 4, { fileSize: 10 }), s('a', 1, { fileSize: 900 }), s('b', 2, { fileSize: 800 })],
    legs([['a', 'live'], ['b', 'live']]),
  );
  assert.equal(out[0].sessionId, 'live');
});

test('a chain whose live leg is missing falls back to the newest present leg', () => {
  const out = collapseLegs([s('a', 1), s('b', 2)], legs([['a', 'gone'], ['b', 'gone']]));
  assert.equal(out.length, 1);
  assert.equal(out[0].sessionId, 'b');
});

test('a compaction boilerplate title gives way to one the user typed', () => {
  const out = collapseLegs(
    [
      s('typed', 1, { fileSize: 800, title: 'Fix the payout rounding' }),
      s('compacted', 2, { fileSize: 9000, title: 'This session is being continued from a previous conversation' }),
    ],
    legs([['typed', 'compacted']]),
  );
  assert.equal(out[0].sessionId, 'compacted');
  assert.equal(out[0].title, 'Fix the payout rounding');
});

test('unrelated sessions sharing a title are left alone', () => {
  const out = collapseLegs([s('a', 1), s('b', 2)], legs([]));
  assert.equal(out.length, 2);
  assert.ok(out.every((r) => r.legs === undefined));
});

test('a single-leg chat carries no leg count', () => {
  const out = collapseLegs([s('a', 1)], legs([['a', 'b']]));
  assert.equal(out.length, 1);
  assert.equal(out[0].legs, undefined);
});

test('a chain whose newest leg is absent still shows its newest present leg', () => {
  // The current leg may be archived or outside the listing window; its earlier
  // legs must not vanish along with it.
  const out = collapseLegs([s('a', 1), s('b', 2)], legs([['a', 'c'], ['b', 'c']]));
  assert.equal(out.length, 1);
  assert.equal(out[0].sessionId, 'b');
  assert.equal(out[0].legs, 2);
});

test('the same chain in two profiles stays two rows', () => {
  const rows = [s('a', 1), { ...s('a', 2), profileId: 'db' }];
  const out = collapseLegs(rows, legs([]));
  assert.equal(out.length, 2);
});

test('a folder recorded on an older leg is carried onto the row', () => {
  const out = collapseLegs(
    [s('a', 1, { cwd: '/code/liveops-hub' }), s('b', 2)],
    legs([['a', 'b']]),
  );
  assert.equal(out[0].sessionId, 'b');
  assert.equal(out[0].cwd, '/code/liveops-hub');
});

test('the store supplies a folder when no leg recorded one', () => {
  const meta = new Map([['b', { title: null, cwd: '/code/liveops-hub', archived: false }]]);
  const out = collapseLegs([s('b', 2)], legs([]), meta);
  assert.equal(out[0].cwd, '/code/liveops-hub');
});

test('a folder already on the row is never overwritten by the store', () => {
  const meta = new Map([['b', { title: null, cwd: '/wrong', archived: false }]]);
  const out = collapseLegs([s('b', 2, { cwd: '/right' })], legs([]), meta);
  assert.equal(out[0].cwd, '/right');
});

test('rows come back newest first', () => {
  const out = collapseLegs([s('a', 5), s('b', 9), s('c', 1)], legs([]));
  assert.deepEqual(out.map((r) => r.sessionId), ['b', 'a', 'c']);
});

test('collapsing never invents or loses a conversation', () => {
  const rows = [s('a', 1), s('b', 2), s('c', 3), s('d', 4)];
  const out = collapseLegs(rows, legs([['a', 'b']]));
  assert.equal(out.length, 3);
  const counted = out.reduce((n, r) => n + (r.legs || 1), 0);
  assert.equal(counted, rows.length);
});

test('a chat archived in the CLI keeps its flag when legs collapse, from the live leg', () => {
  const out = collapseLegs(
    [s('a', 1, { archivedInCli: false }), s('b', 2, { archivedInCli: true })],
    legs([['a', 'b']]),
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].archivedInCli, true);
});
