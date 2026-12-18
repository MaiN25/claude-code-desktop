'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { costDaysOf } = require('../src/main/spend-records');

const line = (o) => JSON.stringify(o);
const rec = (total, opusCost, ts, sessionId = 's1') => [
  line({ type: 'user', timestamp: ts }),
  line({ type: 'cost-state', sessionId, totalCostUSD: total, modelUsage: { opus: { costUSD: opusCost, inputTokens: total * 10, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }),
].join('\n');

test('growth between cost records is charged to the day of the later one', () => {
  const text = [rec(1, 1, '2026-12-10T12:00:00Z'), rec(3, 3, '2026-12-11T12:00:00Z'), rec(3.5, 3.5, '2026-12-11T15:00:00Z')].join('\n');
  const days = costDaysOf(text, 's1');
  const d10 = Object.entries(days).find(([k]) => k.endsWith('-10'))[1];
  const d11 = Object.entries(days).find(([k]) => k.endsWith('-11'))[1];
  assert.equal(d10.usd, 1);
  assert.equal(d11.usd, 2.5);
  assert.equal(d11.models.opus, 2.5);
});

test('records copied from another chat are skipped; a reset counts as new', () => {
  const text = [rec(5, 5, '2026-12-10T12:00:00Z', 'parent'), rec(1, 1, '2026-12-10T13:00:00Z'), rec(0.5, 0.5, '2026-12-10T14:00:00Z')].join('\n');
  const total = Object.values(costDaysOf(text, 's1')).reduce((a, d) => a + d.usd, 0);
  assert.equal(total, 1.5, "the parent's $5 is not this chat's; after a reset the $0.5 is new");
});
