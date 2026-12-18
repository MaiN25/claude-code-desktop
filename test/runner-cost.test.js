'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { subagentModelFor, tierOf } = require('../src/main/subagent-tier');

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

test('the Default model is read from the provider, then settings.json', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { defaultModelOf, readSettings } = require('../src/main/chat-options');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-cfg-'));
  try {
    assert.equal(defaultModelOf({ ANTHROPIC_MODEL: 'gw-haiku' }, { model: 'opus' }), 'gw-haiku');
    assert.equal(defaultModelOf({}, readSettings(dir)), undefined);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'haiku' }));
    assert.equal(defaultModelOf({}, readSettings(dir)), 'haiku');
    assert.equal(subagentModelFor('none', defaultModelOf({}, readSettings(dir)), 'sonnet'), null, 'a Haiku default keeps Haiku subagents');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
