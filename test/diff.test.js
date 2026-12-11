'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { lineDiff, withContext, stats, editsOf } = require('../src/renderer/diff');

test('a one-line change shows as delete then add, the rest unchanged', () => {
  const d = lineDiff('a\nb\nc', 'a\nB\nc');
  assert.deepEqual(d.map((l) => l.type), ['same', 'del', 'add', 'same']);
  assert.deepEqual(stats(d), { added: 1, removed: 1 });
});

test('inserted lines are adds only', () => {
  const d = lineDiff('a\nc', 'a\nb\nc');
  assert.deepEqual(d.map((l) => `${l.type}:${l.text}`), ['same:a', 'add:b', 'same:c']);
});

test('context folds far-away unchanged lines into a gap', () => {
  const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
  const after = before.replace('l10', 'X');
  const out = withContext(lineDiff(before, after), 2);
  assert.equal(out[0].type, 'gap');
  assert.equal(out[0].count, 8);
  assert.equal(out.at(-1).type, 'gap');
  assert.equal(out.filter((l) => l.type !== 'gap').length, 6);
});

test('editsOf recognises Edit, MultiEdit and Write, and nothing else', () => {
  assert.equal(editsOf('Edit', { old_string: 'a', new_string: 'b' }).length, 1);
  assert.equal(editsOf('MultiEdit', { edits: [{}, {}] }).length, 2);
  assert.equal(editsOf('Write', { content: 'x' })[0].whole, true);
  assert.equal(editsOf('Bash', { command: 'ls' }), null);
});
