'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { subagentModelFor } = require('../src/main/subagent-tier');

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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
