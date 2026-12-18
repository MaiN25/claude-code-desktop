'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { DAY_MS, formatTokens, relativeTime, dayGroup, money, dayKey, bytes, formatDuration, countdown, plural, modelName } = require('../src/renderer/format');

test('token counts read as K and M, with a dash for no number', () => {
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(12_500), '12.5K');
  assert.equal(formatTokens(2000), '2K');
  assert.equal(formatTokens(150_000), '150K');
  assert.equal(formatTokens(1_200_000), '1.2M');
  assert.equal(formatTokens(25_000_000), '25M');
  assert.equal(formatTokens(undefined), '—');
  assert.equal(formatTokens(NaN), '—');
});

test('relative times step from minutes to hours to days', () => {
  const now = Date.UTC(2026, 0, 10, 12);
  assert.equal(relativeTime(now - 20_000, now), 'just now');
  assert.equal(relativeTime(now - 5 * 60_000, now), '5m ago');
  assert.equal(relativeTime(now - 3 * 3600_000, now), '3h ago');
  assert.equal(relativeTime(now - 2 * 86400_000, now), '2d ago');
  assert.equal(relativeTime(now - 30 * 86400_000, now), new Date(now - 30 * 86400_000).toLocaleDateString());
});

test('day headings are Today, Yesterday, Previous 7 days, then the month', () => {
  const now = new Date(2026, 0, 10, 15).getTime();
  assert.equal(dayGroup(new Date(2026, 0, 10, 1).getTime(), now), 'Today');
  assert.equal(dayGroup(new Date(2026, 0, 9, 23).getTime(), now), 'Yesterday');
  assert.equal(dayGroup(new Date(2026, 0, 5).getTime(), now), 'Previous 7 days');
  const old = new Date(2025, 10, 2).getTime();
  assert.equal(dayGroup(old, now), new Date(old).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));
});

test('money is two decimals with thousands separators', () => {
  assert.equal(money(0.0042), '$0.00');
  assert.equal(money(3.456), '$3.46');
  assert.equal(money(250.4), '$250.40');
  assert.equal(money(17338), '$17,338.00');
  assert.equal(money(NaN), '$0.00');
});

test('day keys are local YYYY-MM-DD', () => {
  assert.equal(dayKey(new Date(2026, 2, 5, 23, 59)), '2026-03-05');
});

test('sizes read as GB, MB, or at least 1 KB', () => {
  assert.equal(bytes(2.5e9), '2.5 GB');
  assert.equal(bytes(3.21e6), '3.2 MB');
  assert.equal(bytes(4_400), '4 KB');
  assert.equal(bytes(10), '1 KB');
});

test('durations read as seconds, then minutes and padded seconds', () => {
  assert.equal(formatDuration(500), '');
  assert.equal(formatDuration(undefined), '');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(185_000), '3m 05s');
});

test('plural adds an s to every count but one', () => {
  assert.equal(plural(1, 'chat'), '1 chat');
  assert.equal(plural(0, 'chat'), '0 chats');
  assert.equal(plural(3, 'linked session'), '3 linked sessions');
});

test('a countdown reads as minutes and two-digit seconds', () => {
  assert.equal(countdown(245), '4:05');
  assert.equal(countdown(59), '0:59');
  assert.equal(countdown(600), '10:00');
});

test('a day is 24 hours of milliseconds', () => {
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
});

test('a model reads the same everywhere: its label, plus the provider id when different', () => {
  const models = [{ value: 'haiku', label: 'Haiku 5.5', resolved: 'claude-haiku-5-5' }, { value: 'opus', label: 'Opus', resolved: 'opus' }];
  assert.equal(modelName('haiku', models), 'Haiku 5.5 · claude-haiku-5-5');
  assert.equal(modelName('claude-haiku-5-5', models), 'Haiku 5.5 · claude-haiku-5-5');
  assert.equal(modelName('opus', models), 'Opus');
  assert.equal(modelName('other', models), 'other');
  assert.equal(modelName(null, models), '');
});
