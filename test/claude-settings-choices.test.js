'use strict';
/* The pick lists for the Claude Code settings sheet: models and output styles. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const load = Module._load;
Module._load = function withFakeElectron(request, ...rest) {
  return request === 'electron' ? { ipcMain: { handle() {} } } : load.call(this, request, ...rest);
};
const { modelChoices, userStyles, frontMatterName, BUILT_IN_STYLES } = require('../src/main/ipc/claude-settings');

test('models: aliases first, then the provider\'s own ids without repeats', () => {
  const list = modelChoices({ label: 'Gateway', fields: { opusModel: 'gw/opus-x', sonnetModel: 'sonnet', haikuModel: '  ', model: 'gw/opus-x' } });
  assert.deepEqual(list.slice(0, 3).map((m) => m.value), ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(list.filter((m) => m.group === 'Gateway').map((m) => m.value), ['gw/opus-x']);
  assert.ok(modelChoices(null).every((m) => m.group === 'Aliases'));
});

test('output styles: names from front matter or file names, none for a missing folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-styles-'));
  try {
    assert.deepEqual(userStyles(dir), []);
    const styles = path.join(dir, 'output-styles');
    fs.mkdirSync(styles);
    fs.writeFileSync(path.join(styles, 'terse.md'), 'Be brief.');
    fs.writeFileSync(path.join(styles, 'file-name.md'), '---\nname: "Pirate"\ndescription: x\n---\nArr');
    fs.writeFileSync(path.join(styles, 'Learning.md'), 'shadows a built-in');
    fs.writeFileSync(path.join(styles, 'notes.txt'), 'not a style');
    assert.deepEqual(userStyles(dir), ['Pirate', 'terse']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(BUILT_IN_STYLES, ['default', 'Explanatory', 'Learning']);
  assert.equal(frontMatterName('no front matter'), null);
});
