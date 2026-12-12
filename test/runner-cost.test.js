'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { subagentModelFor, tierOf } = require('../src/main/runner');

test('tier of a model name, unknown counts as the most expensive', () => {
  assert.equal(tierOf('claude-haiku-5-5'), 'haiku');
  assert.equal(tierOf('gw-claude-sonnet-5-5[1m]'), 'sonnet');
  assert.equal(tierOf('opus'), 'opus');
  assert.equal(tierOf(undefined), 'opus');
});

test('subagents get a cheaper tier only, never a dearer one', () => {
  // 'none' is no provider: modelFor falls back to the tier alias.
  assert.equal(subagentModelFor('none', 'opus', 'sonnet'), 'sonnet');
  assert.equal(subagentModelFor('none', undefined, 'sonnet'), 'sonnet');
  assert.equal(subagentModelFor('none', 'claude-sonnet-5-5', 'sonnet'), null);
  assert.equal(subagentModelFor('none', 'haiku', 'sonnet'), null);
  assert.equal(subagentModelFor('none', 'sonnet', 'haiku'), 'haiku');
  assert.equal(subagentModelFor('none', 'opus', 'inherit'), null);
});
