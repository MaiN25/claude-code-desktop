'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { splitCost, addToDay, mergeDays } = require('../src/renderer/spend');

test('a cost splits by tokens times relative price, and adds back up', () => {
  const s = splitCost(1, { input: 0, cacheRead: 2_000_000, cacheWrite: 0, output: 20_000 });
  assert.ok(Math.abs(s.cacheRead + s.output - 1) < 1e-9);
  assert.ok(s.cacheRead > s.output, '2M cache reads (0.1x) outweigh 20k output (5x)');
});

test('a day records sources, models and chats', () => {
  let d = addToDay(null, 0.5, { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 100 }, { kind: 'chat', model: 'opus', chatKey: 'ai:1', title: 'A' });
  d = addToDay(d, 0.02, null, { kind: 'review' });
  assert.equal(d.turns, 2);
  assert.equal(d.kinds.chat, 0.5);
  assert.equal(d.kinds.review, 0.02);
  assert.equal(d.models.opus, 0.5);
  assert.deepEqual(d.chats['ai:1'], { usd: 0.5, title: 'A' });
  assert.ok(Math.abs(d.split.input + d.split.cacheRead + d.split.output + d.split.cacheWrite - 0.52) < 1e-9);
});

test('days recorded before the breakdown existed still merge', () => {
  const m = mergeDays([{ usd: 1, turns: 3, input: 10, output: 5 }, addToDay(null, 0.5, null, { kind: 'title' })]);
  assert.equal(m.usd, 1.5);
  assert.equal(m.kinds.earlier, 1);
  assert.equal(m.kinds.title, 0.5);
  assert.equal(m.split.earlier, 1);
  assert.equal(m.split.input, 0.5);
});

test('an old-format day keeps its earlier spend when new charges are added', () => {
  const d = addToDay({ usd: 9, turns: 4, input: 0, output: 0 }, 1, { input_tokens: 100, output_tokens: 10 }, { kind: 'chat' });
  assert.equal(d.usd, 10);
  assert.equal(d.kinds.earlier, 9);
  assert.equal(d.split.earlier, 9);
  const parts = Object.values(d.split).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(parts - 10) < 1e-9, 'the parts add up to the total');
});

test('the cache lives an hour on a subscription, five minutes elsewhere', () => {
  const { cacheExpired } = require('../src/renderer/spend');
  const now = 10_000_000;
  assert.equal(cacheExpired({ lastActivity: now - 30 * 60_000, providerType: 'claude-ai', now }), false);
  assert.equal(cacheExpired({ lastActivity: now - 61 * 60_000, providerType: 'claude-ai', now }), true);
  assert.equal(cacheExpired({ lastActivity: now - 6 * 60_000, providerType: 'gateway', now }), true);
  assert.equal(cacheExpired({ lastActivity: null, providerType: 'gateway', now }), false);
});

test('records from Claude Code become a day, split per model', () => {
  const { fromRecords, helpersOnly } = require('../src/renderer/spend');
  const d = fromRecords({ usd: 2, tok: { input: 10, cacheRead: 1000, cacheWrite: 100, output: 50 }, models: { opus: 2 }, modelTok: { opus: { input: 10, cacheRead: 1000, cacheWrite: 100, output: 50, usd: 2 } }, chats: { 'ai:1': 2 } }, () => 'T');
  assert.equal(d.kinds.chat, 2);
  assert.deepEqual(d.chats['ai:1'], { usd: 2, title: 'T' });
  const parts = Object.values(d.split).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(parts - 2) < 1e-9);
  assert.equal(helpersOnly({ usd: 3, kinds: { chat: 2, review: 1 } }).usd, 1, 'chat spend is left to the records');
});
