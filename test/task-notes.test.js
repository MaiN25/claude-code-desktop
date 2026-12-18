'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseTaskNotification } = require('../src/main/task-notes');
const { normalize } = require('../src/main/session-replay');

const note = '<task-notification><task-id>t1</task-id><tool-use-id>toolu_abc</tool-use-id><status>completed</status><summary>Agent "Sweep" finished</summary><note>x</note><result>## Findings\nThe flag is off.</result><usage>u</usage></task-notification>';

test('a completion notification gives the tool id, status, summary and report', () => {
  assert.deepEqual(parseTaskNotification(note), { toolId: 'toolu_abc', taskId: 't1', status: 'completed', summary: 'Agent "Sweep" finished', result: '## Findings\nThe flag is off.' });
  assert.equal(parseTaskNotification('just text'), null);
});

test('in a saved chat it becomes a task result, not your message', () => {
  const turns = normalize([{ type: 'user', origin: { kind: 'task-notification' }, message: { content: [{ type: 'text', text: note }] } }]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, 'task-result');
  assert.equal(turns[0].toolId, 'toolu_abc');
});

test('a subagent that did not finish is shown, matched by name', () => {
  const stopped = '<task-notification><task-id>t4</task-id><status>stopped</status><summary>Background agent "Columbo: client source" didn\'t finish before the process exited</summary><note>n</note></task-notification>';
  const turns = normalize([{ type: 'user', message: { content: [{ type: 'text', text: stopped }] } }]);
  assert.equal(turns[0].role, 'task-result');
  assert.equal(turns[0].status, 'stopped');
  assert.equal(turns[0].result, '');
});
