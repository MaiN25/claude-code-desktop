'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { subagentModelFor, normalizeSubagentModel } = require('../src/main/subagent-tier');
const { costPrefs } = require('../src/main/prefs');
const { chatHooks } = require('../src/main/chat-options');

const { systemAppend } = require('../src/main/chat-options');

// Auto mode refuses a call a hook rewrote after its review, so no hook may
// change an Agent or Task call's input.
test('no PreToolUse hook rewrites an Agent or Task call', async () => {
  for (const subagentsWait of [true, false]) {
    const hooks = chatHooks({ subagentsWait, subagentUse: 'needed' }, () => {});
    for (const { matcher, hooks: fns } of hooks.PreToolUse || []) {
      for (const tool_name of ['Agent', 'Task']) {
        if (!new RegExp(matcher).test(tool_name)) continue;
        for (const fn of fns) {
          const r = await fn({ tool_name, tool_input: { prompt: 'x', model: 'opus' } });
          assert.equal(r?.hookSpecificOutput?.updatedInput, undefined);
        }
      }
    }
  }
});

test('"Wait for results" asks for foreground subagents in the system prompt', () => {
  const ask = 'run_in_background: false';
  assert.ok(systemAppend({ subagentsWait: true, subagentUse: 'needed' }).includes(ask));
  assert.ok(systemAppend({ subagentsWait: true, subagentUse: 'free' }).includes(ask));
  assert.ok(!systemAppend({ subagentsWait: false, subagentUse: 'needed' }).includes(ask));
  assert.ok(!systemAppend({ subagentsWait: true, subagentUse: 'off' }).includes(ask), 'no Agent tool to ask about');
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
    // Only a main model set: it is not a name for the Haiku tier.
    assert.equal(load({ model: 'gw-main' }).subagentModelFor('gw', 'haiku'), null);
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
