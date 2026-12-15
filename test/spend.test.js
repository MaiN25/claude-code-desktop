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

test('context numbers draw against the raw window and compact at the SDK window', () => {
  const { contextNumbers } = require('../src/renderer/spend');
  assert.equal(contextNumbers(null), null);
  assert.equal(contextNumbers({ error: 'no chat' }), null);
  assert.deepEqual(contextNumbers({ totalTokens: 50_000, maxTokens: 180_000, rawMaxTokens: 200_000, percentage: 27 }), { total: 50_000, max: 200_000, window: 180_000, pct: 27 });
  // Older SDKs: snake_case, and no percentage to take.
  assert.deepEqual(contextNumbers({ total_tokens: 50_000, max_tokens: 200_000 }), { total: 50_000, max: 200_000, window: 200_000, pct: 25 });
  assert.deepEqual(contextNumbers({ categories: [] }), { total: 0, max: 1, window: null, pct: 0 });
});

/* ----------------------------- usage limits ----------------------------- */

const { limitLabel, resetText, limitLevel, limitSummary } = require('../src/renderer/spend');

// Saturday 13 Dec 2026, 10:00 local time.
const NOW = new Date(2026, 11, 13, 10, 0).getTime();
const at = (...a) => new Date(...a).getTime();

test('usage windows have short labels', () => {
  assert.equal(limitLabel('five_hour'), '5-hour');
  assert.equal(limitLabel('seven_day'), 'Weekly');
  assert.equal(limitLabel('seven_day_opus'), 'Weekly Opus');
  assert.equal(limitLabel(null), 'Usage');
});

test('reset times read as a clock today, a weekday this week, else a date', () => {
  assert.equal(resetText(at(2026, 11, 13, 15, 40), NOW), '3:40 pm');
  assert.equal(resetText(at(2026, 11, 13, 0, 5), NOW), '12:05 am');
  assert.equal(resetText(at(2026, 11, 15, 9, 0), NOW), 'Tue 9:00 am');
  assert.equal(resetText(at(2026, 11, 20, 12, 0), NOW), 'Dec 20 12:00 pm');
  // Epoch seconds, as the SDK sends them, read the same as ms.
  assert.equal(resetText(at(2026, 11, 13, 15, 40) / 1000, NOW), '3:40 pm');
  assert.equal(resetText(null, NOW), '');
});

test('a limit is amber at a warning or 80%, red once reached', () => {
  assert.equal(limitLevel({ status: 'allowed', utilization: 0.5 }), 'ok');
  assert.equal(limitLevel({ status: 'allowed', utilization: 0.8 }), 'warn');
  assert.equal(limitLevel({ status: 'allowed_warning', utilization: null }), 'warn');
  assert.equal(limitLevel({ status: 'rejected', utilization: 0.4 }), 'bad');
});

test('the status segment shows the window closest to its limit and lists them all', () => {
  const s = limitSummary({
    five_hour: { status: 'allowed', type: 'five_hour', utilization: 0.82, resetsAt: at(2026, 11, 13, 15, 40) / 1000 },
    seven_day: { status: 'allowed', type: 'seven_day', utilization: 0.4, resetsAt: at(2026, 11, 15, 9, 0) / 1000 },
  }, NOW);
  assert.equal(s.text, '5-hour 82% · resets 3:40 pm');
  assert.equal(s.level, 'warn');
  assert.equal(s.title, '5-hour: 82% used, resets 3:40 pm\nWeekly: 40% used, resets Tue 9:00 am');
});

test('a reached limit wins, and overage is mentioned', () => {
  const s = limitSummary({
    five_hour: { status: 'allowed', type: 'five_hour', utilization: 0.9, resetsAt: at(2026, 11, 13, 15, 40) },
    seven_day: { status: 'rejected', type: 'seven_day', utilization: null, resetsAt: at(2026, 11, 15, 9, 0), usingOverage: true, overageResetsAt: at(2026, 11, 31, 0, 0) },
  }, NOW);
  assert.equal(s.text, 'Weekly limit reached · resets Tue 9:00 am · using overage');
  assert.equal(s.level, 'bad');
  assert.match(s.title, /Weekly: limit reached, resets Tue 9:00 am/);
  assert.match(s.title, /Using overage until Dec 31 12:00 am$/);
});

test('nothing shows without a figure, or once a window has reset', () => {
  assert.equal(limitSummary({}, NOW), null);
  assert.equal(limitSummary(null, NOW), null);
  assert.equal(limitSummary({ five_hour: { status: 'allowed', type: 'five_hour', utilization: null, resetsAt: null } }, NOW), null);
  assert.equal(limitSummary({ five_hour: { status: 'rejected', type: 'five_hour', resetsAt: at(2026, 11, 13, 9, 0) } }, NOW), null);
});
