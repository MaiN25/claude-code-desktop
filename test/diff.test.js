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

test('linesOf folds an edit to its context and shows a Write as all additions', () => {
  const { linesOf } = require('../src/renderer/diff');
  const before = Array.from({ length: 12 }, (_, i) => `l${i}`).join('\n');
  const lines = linesOf({ before, after: before.replace('l6', 'X') });
  assert.deepEqual(lines.map((l) => l.type), ['gap', 'same', 'same', 'same', 'del', 'add', 'same', 'same', 'same', 'gap']);
  assert.deepEqual(linesOf({ after: 'a\nb', whole: true }), [{ type: 'add', text: 'a' }, { type: 'add', text: 'b' }]);
});

test('diffText writes unified lines and marks gaps and edit breaks with @@', () => {
  const { diffText } = require('../src/renderer/diff');
  assert.equal(diffText([{ before: 'a\nb', after: 'a\nc' }, { after: 'new', whole: true }]), ' a\n-b\n+c\n@@\n+new');
});

test('editsByFile collects each file\'s edits in order and skips other tools', () => {
  const { editsByFile } = require('../src/renderer/diff');
  const byFile = editsByFile([
    { name: 'Edit', input: { file_path: '/a.js', old_string: '1', new_string: '2' } },
    { name: 'Bash', input: { command: 'ls' } },
    { name: 'Write', input: { file_path: '/b.md', content: 'x' } },
    { name: 'MultiEdit', input: { file_path: '/a.js', edits: [{ old_string: '3', new_string: '4' }] } },
  ]);
  assert.deepEqual([...byFile.keys()], ['/a.js', '/b.md']);
  assert.deepEqual(byFile.get('/a.js').map((e) => e.after), ['2', '4']);
});
