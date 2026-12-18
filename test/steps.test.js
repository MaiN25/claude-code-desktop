'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toolVerb, summarizeSteps } = require('../src/renderer/steps');

const step = (name, input = null) => ({ name, input });

test('a tool call is named as a verb, not as a wire name', () => {
  assert.equal(toolVerb('Read'), 'Read');
  assert.equal(toolVerb('Bash'), 'Ran');
  assert.equal(toolVerb('Edit'), 'Edited');
});

test('an MCP tool drops its server and reads as words', () => {
  assert.equal(toolVerb('mcp__slack-mcp__reply_in_thread'), 'Reply in thread');
  assert.equal(toolVerb('mcp__azure-devops__create_pull_request'), 'Create pull request');
  // A server name with underscores must not be mistaken for the tool name.
  assert.equal(toolVerb('mcp__YH_time-tracker__weekly_grid'), 'Weekly grid');
});

test('an unknown tool keeps its own name', () => {
  assert.equal(toolVerb('SomeFutureTool'), 'SomeFutureTool');
});

test('one step of a kind is named, several are counted', () => {
  assert.equal(
    summarizeSteps([step('Read', { file_path: '/a/b/phase-03.md' })]),
    'Read phase-03.md',
  );
  assert.equal(
    summarizeSteps([
      step('Read', { file_path: '/a/one.md' }),
      step('Read', { file_path: '/a/two.md' }),
    ]),
    'Read 2 files',
  );
});

test('a mixed run reads as one line', () => {
  const line = summarizeSteps([
    step('Read', { file_path: '/x/phase-03.md' }),
    step('Bash', { command: 'git status' }),
    step('Bash', { command: 'git log' }),
    step('mcp__x__list_sessions', {}),
  ]);
  assert.equal(line, 'Read phase-03.md, ran 2 commands, called list sessions');
});

test('thinking is not an action, but is reported when it is all there was', () => {
  assert.equal(summarizeSteps([step('Thinking')]), 'Thought it through');
  assert.equal(
    summarizeSteps([step('Thinking'), step('Bash', { command: 'ls' }), step('Thinking')]),
    'Ran a command',
  );
});

test('a step with no usable input still reads sensibly', () => {
  assert.equal(summarizeSteps([step('Read', {})]), 'Read a file');
  assert.equal(summarizeSteps([step('Grep', null)]), 'Searched for a pattern');
  assert.equal(summarizeSteps([]), 'Worked on it');
});

test('several tools of one kind are counted, not listed', () => {
  const line = summarizeSteps([
    step('mcp__a__one', {}), step('mcp__a__two', {}), step('mcp__a__three', {}),
  ]);
  assert.equal(line, 'Called 3 tools');
});

test('a sub-chat suggestion reads as one, not as a called tool', () => {
  const line = summarizeSteps([{ name: 'mcp__sub-chats__propose_sub_chat', input: { title: 'x', brief: 'y' } }]);
  assert.equal(line, 'Suggested a sub-chat');
  assert.equal(toolVerb('mcp__sub-chats__propose_sub_chat'), 'Suggested a sub-chat');
});

test('the agent tally counts the running ones while any run', () => {
  const { agentTally } = require('../src/renderer/steps');
  assert.equal(agentTally(['running', 'done', 'running', 'running']), '3 of 4 agents running');
  assert.equal(agentTally(['done', 'running']), '1 of 2 agents running');
  assert.equal(agentTally(['running']), '1 agent running');
});

test('the agent tally says what they came to once none run', () => {
  const { agentTally } = require('../src/renderer/steps');
  assert.equal(agentTally(['done', 'done', 'done', 'done']), '4 agents done');
  assert.equal(agentTally(['done']), '1 agent done');
  assert.equal(agentTally(['done', 'failed', 'done', 'stopped']), '2 agents done, 1 failed, 1 stopped');
  assert.equal(agentTally(['stopped']), '1 agent stopped');
  assert.equal(agentTally(['failed', 'failed']), '2 agents failed');
  assert.equal(agentTally(['done', 'odd']), '1 agent done, 1 finished');
});

test('no agents, no tally', () => {
  const { agentTally } = require('../src/renderer/steps');
  assert.equal(agentTally([]), '');
  assert.equal(agentTally(null), '');
});
