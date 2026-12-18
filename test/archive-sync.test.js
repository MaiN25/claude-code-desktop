'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { archivedFromListing, HOLD_MS } = require('../src/renderer/archive-sync');

const key = (s) => s.id;
const list = (...pairs) => pairs.map(([id, archivedInCli]) => ({ id, archivedInCli }));

test('follows the listing flag when nothing is pending', () => {
  const out = archivedFromListing(list(['a', true], ['b', false]), key, new Map(), 1000);
  assert.deepEqual([...out], ['a']);
});

test('a local unarchive wins over a listing that still says archived', () => {
  const pending = new Map([['a', 1000]]);
  const out = archivedFromListing(list(['a', true]), key, pending, 2000);
  assert.equal(out.has('a'), false);
  assert.equal(pending.has('a'), true);
});

test('the hold is dropped once the listing agrees', () => {
  const pending = new Map([['a', 1000]]);
  archivedFromListing(list(['a', false]), key, pending, 2000);
  assert.equal(pending.has('a'), false);
});

test('the hold runs out, so a chat archived again elsewhere shows archived', () => {
  const pending = new Map([['a', 1000]]);
  const out = archivedFromListing(list(['a', true]), key, pending, 1000 + HOLD_MS);
  assert.equal(out.has('a'), true);
  assert.equal(pending.size, 0);
});
