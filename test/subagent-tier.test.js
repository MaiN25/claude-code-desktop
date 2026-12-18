'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { subagentModelFor, normalizeSubagentModel } = require('../src/main/subagent-tier');
const { costPrefs } = require('../src/main/prefs');
const { chatHooks } = require('../src/main/chat-options');

const preToolUse = (chat, tool_input) => chatHooks(chat, () => {}).PreToolUse[0].hooks[0]({ tool_input });

test('a model the call names is left untouched', async () => {
  const r = await preToolUse({ subagentsWait: true, subagentModel: 'haiku' }, { prompt: 'x', model: 'opus', run_in_background: false });
  assert.deepEqual(r, { continue: true });
  const w = await preToolUse({ subagentsWait: true }, { prompt: 'x', model: 'opus' });
  assert.equal(w.hookSpecificOutput.updatedInput.model, 'opus');
  const none = await preToolUse({ subagentsWait: true }, { prompt: 'Find files' });
  assert.equal(none.hookSpecificOutput.updatedInput.model, undefined, 'no model is chosen for it');
});

test('inherit sets no override', () => {
  assert.equal(subagentModelFor('none', 'inherit'), null);
  assert.equal(subagentModelFor('none', undefined), null);
});

test('a fixed tier applies even above the chat tier', () => {
  // 'none' is no provider: modelFor falls back to the tier alias.
  assert.equal(subagentModelFor('none', 'opus'), 'opus');
  assert.equal(subagentModelFor('none', 'haiku'), 'haiku');
  assert.equal(subagentModelFor('none', 'sonnet'), 'sonnet');
});

test('a gateway without a name for the tier keeps the chat model, one with a name gets it', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-sub-data-'));
  const saved = process.env.CCD_DATA_DIR;
  const files = ['profiles-store', 'profiles', 'subagent-tier'].map((m) => require.resolve(`../src/main/${m}`));
  const forget = () => files.forEach((f) => delete require.cache[f]);
  try {
    const gw = (fields) => ({ id: 'gw', label: 'GW', type: 'gateway', configDir: path.join(data, 'cfg'), keychainItem: 'ccd-test-unused', fields: { baseUrl: 'https://gw.example', ...fields } });
    const load = (fields) => {
      fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([gw(fields)]));
      process.env.CCD_DATA_DIR = data;
      forget();
      return require('../src/main/subagent-tier');
    };
    assert.equal(load({}).subagentModelFor('gw', 'opus'), null);
    assert.equal(load({ opusModel: 'gw-opus-x' }).subagentModelFor('gw', 'opus'), 'gw-opus-x');
  } finally {
    forget();
    if (saved === undefined) delete process.env.CCD_DATA_DIR;
    else process.env.CCD_DATA_DIR = saved;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test("a saved 'auto' or unknown value reads as inherit", () => {
  assert.equal(normalizeSubagentModel('auto'), 'inherit');
  assert.equal(normalizeSubagentModel('nonsense'), 'inherit');
  assert.equal(normalizeSubagentModel('opus'), 'opus');
  assert.equal(costPrefs({ subagentModel: 'auto' }).subagentModel, 'inherit');
  assert.equal(costPrefs({}).subagentModel, 'inherit');
  assert.equal(costPrefs({ subagentModel: 'haiku' }).subagentModel, 'haiku');
});
