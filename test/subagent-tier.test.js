'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { pickTier } = require('../src/main/subagent-tier');

test('lookups go to Haiku, judgement to Sonnet', () => {
  assert.equal(pickTier({ description: 'Find config files', prompt: 'List every file that reads FEATURE_FLAGS.' }, 'opus').tier, 'haiku');
  assert.equal(pickTier({ subagent_type: 'Explore', prompt: 'How is auth wired?' }, 'opus').tier, 'haiku');
  assert.equal(pickTier({ description: 'Review auth change', prompt: 'Find bugs and review the change.' }, 'opus').tier, 'sonnet', 'review wins over find');
  assert.equal(pickTier({ description: 'Implement retry', prompt: 'Implement retries in client.js' }, 'opus').tier, 'sonnet');
});

test('never above the chat, never over a named model or a fork', () => {
  assert.equal(pickTier({ prompt: 'Implement it' }, 'claude-sonnet-5-5'), null, 'a Sonnet chat keeps Sonnet subagents');
  assert.equal(pickTier({ prompt: 'List files' }, 'haiku'), null);
  assert.equal(pickTier({ prompt: 'List files', model: 'opus' }, 'opus'), null);
  assert.equal(pickTier({ prompt: 'List files', subagent_type: 'fork' }, 'opus'), null);
  assert.equal(pickTier({ prompt: 'List files' }, 'claude-sonnet-5-5').tier, 'haiku');
});
