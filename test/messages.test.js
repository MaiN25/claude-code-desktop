'use strict';
/*
 * messages.js translate(): one SDK message in, UI events and Conversation
 * updates out. Also checks that a replayed transcript reads blocks the same
 * way the live chat does.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { translate, usableCommands } = require('../src/main/messages');
const { normalize } = require('../src/main/session-replay');

const only = (message, ctx) => {
  const { events, updates } = translate(message, ctx);
  assert.equal(events.length, 1, JSON.stringify(events));
  return { event: events[0], updates };
};

test('init gives the session, commands and connectors, without the app\'s own server', () => {
  const { event, updates } = only({
    type: 'system',
    subtype: 'init',
    session_id: 's1',
    model: 'opus',
    cwd: '/w',
    tools: ['a', 'b'],
    slash_commands: ['compact'],
    terminal_slash_commands: ['exit'],
    mcp_servers: [{ name: 'jira', status: 'connected' }, { name: 'sub-chats', status: 'connected' }],
    skills: [{}],
    plugins: [{ name: 'p' }],
    claude_code_version: '2.1.0',
  });
  assert.deepEqual(event, {
    kind: 'init',
    sessionId: 's1',
    model: 'opus',
    cwd: '/w',
    toolCount: 2,
    slashCommands: ['compact'],
    mcpServers: [{ name: 'jira', status: 'connected', source: null }],
    skillCount: 1,
    plugins: ['p'],
    version: '2.1.0',
  });
  assert.equal(updates.sessionId, 's1');
  assert.deepEqual([...updates.terminalCommands], ['exit']);
});

test('text and thinking deltas carry their lane; other stream events give nothing', () => {
  const delta = (d, lane = null) => ({ type: 'stream_event', parent_tool_use_id: lane, event: { type: 'content_block_delta', delta: d } });
  assert.deepEqual(only(delta({ type: 'text_delta', text: 'hi' })).event, { kind: 'delta', channel: 'text', text: 'hi', lane: null });
  assert.deepEqual(only(delta({ type: 'thinking_delta', thinking: 'hm' }, 't1')).event, { kind: 'delta', channel: 'thinking', text: 'hm', lane: 't1' });
  assert.deepEqual(translate(delta({ type: 'input_json_delta', partial_json: '{' })), { events: [], updates: {} });
  assert.deepEqual(translate({ type: 'stream_event', event: { type: 'message_start' } }).events, []);
});

test('an assistant message gives text, thinking and tool calls in order, and the context reading', () => {
  const { events, updates } = translate({
    type: 'assistant',
    uuid: 'u1',
    parent_tool_use_id: null,
    message: {
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'text', text: 'Looking.' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } },
      ],
      usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 3 },
    },
  });
  assert.deepEqual(events, [
    { kind: 'assistant-thinking', text: 'plan', lane: null },
    { kind: 'assistant-text', text: 'Looking.', lane: null, uuid: 'u1' },
    { kind: 'tool-use', toolId: 't1', name: 'Read', input: { file_path: '/a' }, lane: null },
  ]);
  assert.deepEqual(updates, { contextUsed: 118 });
  // A subagent's usage says nothing about the chat's own context.
  const sub = translate({ type: 'assistant', parent_tool_use_id: 'x', message: { content: [], usage: { input_tokens: 9 } } });
  assert.deepEqual(sub, { events: [], updates: {} });
});

test('a failed API call adds a notice that explains it, on the main thread only', () => {
  const failed = { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'API Error' }] } };
  const { events } = translate(failed);
  assert.equal(events.length, 2);
  assert.equal(events[1].kind, 'notice');
  assert.equal(events[1].level, 'error');
  assert.ok(events[1].text.length > 0);
  assert.equal(translate({ ...failed, error: 'max_output_tokens' }).events[1].level, 'warn');
  assert.equal(translate({ ...failed, parent_tool_use_id: 't1' }).events.length, 1);
  assert.equal(translate({ ...failed, error: 'no_such_code' }).events.length, 1);
});

test('tool results show text and images; task notifications become task results', () => {
  const { events } = translate({
    type: 'user',
    parent_tool_use_id: 'lane1',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'shot' }, { type: 'image', source: {} }] },
        { type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'boom' },
        { type: 'text', text: '<task-notification><tool-use-id>t3</tool-use-id><summary>Done</summary><result>R</result></task-notification>' },
        { type: 'text', text: 'plain words' },
      ],
    },
  });
  assert.deepEqual(events, [
    { kind: 'tool-result', toolId: 't1', isError: false, text: 'shot\n[image]', lane: 'lane1' },
    { kind: 'tool-result', toolId: 't2', isError: true, text: 'boom', lane: 'lane1' },
    { kind: 'task-result', toolId: 't3', taskId: null, status: 'completed', summary: 'Done', result: 'R' },
  ]);
});

test('a peer message starts a turn when the chat is idle, and only then', () => {
  const peer = { type: 'user', message: { content: 'x' }, origin: { kind: 'peer', name: 'w', body: 'hello' } };
  const idle = translate(peer, { busy: false });
  assert.deepEqual(idle.events.map((e) => e.kind), ['turn-start', 'peer-message']);
  assert.equal(idle.events[1].text, 'hello');
  assert.deepEqual(idle.updates, { busy: true });
  const busy = translate(peer, { busy: true });
  assert.deepEqual(busy.events.map((e) => e.kind), ['peer-message']);
  assert.deepEqual(busy.updates, {});
});

test('peer holds use the chat\'s deadline, and settle', () => {
  const held = {
    type: 'system',
    subtype: 'peer_message_hold',
    state: 'held',
    hold_id: 'h1',
    cause: 'mode-mismatch',
    written_at: '2026-12-13T21:59:00.000Z',
  };
  assert.equal(only(held, { holdExpiryMs: 1000 }).event.expiresAt, Date.parse(held.written_at) + 1000);
  assert.equal(only(held, { holdExpiryMs: null }).event.expiresAt, null);
  assert.deepEqual(only({ ...held, state: 'released' }).event, { kind: 'peer-hold-settled', holdId: 'h1', outcome: 'delivered' });
  assert.deepEqual(translate({ ...held, hold_id: undefined }).events, []);
});

test('an MCP elicitation is not an SDK message: translate leaves it to the runner', () => {
  // The card comes from onElicitation (Conversation.askElicitation), so a
  // stray frame by that name must not produce one.
  assert.deepEqual(translate({ type: 'system', subtype: 'mcp-elicitation' }), { events: [], updates: {} });
});

test('task-started and background tasks', () => {
  assert.deepEqual(only({
    type: 'system',
    subtype: 'task_started',
    task_id: 'k1',
    tool_use_id: 't1',
    description: 'Search',
    subagent_type: 'Explore',
  }).event, {
    kind: 'task-started',
    taskId: 'k1',
    toolId: 't1',
    parentTaskId: null,
    description: 'Search',
    subagentType: 'Explore',
    taskType: null,
    spawnDepth: null,
  });
  const { event, updates } = only({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'k1', task_type: 'local_agent', description: 'Search' }],
  });
  assert.deepEqual(event, { kind: 'background-tasks', tasks: [{ taskId: 'k1', taskType: 'local_agent', subagentType: null, description: 'Search' }] });
  assert.deepEqual(updates, { backgroundTasks: 1 });
});

test('compaction: running, failed and done', () => {
  assert.deepEqual(only({ type: 'system', subtype: 'status', status: 'compacting' }).event, { kind: 'compact', state: 'running' });
  assert.deepEqual(only({ type: 'system', subtype: 'status', compact_result: 'failed', compact_error: 'no' }).event, { kind: 'compact', state: 'failed', error: 'no' });
  assert.deepEqual(translate({ type: 'system', subtype: 'status', status: null }).events, []);
  assert.deepEqual(only({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'auto', pre_tokens: 900, post_tokens: 90, duration_ms: 12 },
  }).event, { kind: 'compact', state: 'done', trigger: 'auto', preTokens: 900, postTokens: 90, durationMs: 12 });
});

test('rate limits, command states, command output and the / list', () => {
  assert.equal(only({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', utilization: 1 } }).event.limit.status, 'rejected');
  assert.deepEqual(only({ type: 'command_lifecycle', command_uuid: 'c1', state: 'queued' }).event, { kind: 'command-state', uuid: 'c1', state: 'queued' });
  assert.deepEqual(only({ type: 'system', subtype: 'local_command_output', content: 'Reloaded', parent_tool_use_id: null }).event, { kind: 'command-output', text: 'Reloaded', lane: null });
  const list = [{ name: 'exit' }, { name: 'review', description: 'Review', aliases: ['r'], builtin: true }, null, { name: 5 }];
  const { event } = only({ type: 'system', subtype: 'commands_changed', commands: list }, { terminalCommands: new Set(['exit']) });
  assert.deepEqual(event, { kind: 'commands', commands: [{ name: 'review', description: 'Review', argumentHint: '', aliases: ['r'], builtin: true }] });
  assert.deepEqual(usableCommands(list).map((c) => c.name), ['exit', 'review']);
});

test('an API retry is one notice, updated in place', () => {
  const { event } = only({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 5, retry_delay_ms: 3000, error_status: 529 });
  assert.equal(event.kind, 'notice');
  assert.equal(event.key, 'api-retry');
  assert.equal(event.level, 'warn');
});

test('turn end: cost since opened here, errors explained, and the chat no longer busy', () => {
  const ok = only({ type: 'result', subtype: 'success', total_cost_usd: 1.5, duration_ms: 10, usage: {}, is_error: false }, { costBase: 1 });
  assert.equal(ok.event.kind, 'turn-end');
  assert.equal(ok.event.costUsd, 0.5);
  assert.equal(ok.event.lifetimeCostUsd, 1.5);
  assert.equal(ok.event.text, undefined);
  assert.deepEqual(ok.updates, { busy: false });
  const failed = only({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['it broke'] });
  assert.equal(failed.event.isError, true);
  assert.match(failed.event.text, /it broke/);
});

test('unknown types and subtypes, even Object\'s own names, give nothing', () => {
  for (const m of [{ type: 'later' }, { type: 'constructor' }, { type: 'system', subtype: 'toString' }, { type: 'system' }, {}, null]) {
    assert.deepEqual(translate(m), { events: [], updates: {} });
  }
});

test('live and replay show the same text for a tool result with an image', () => {
  const message = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Screenshot taken' }, { type: 'image', source: { type: 'base64', data: '' } }] }] },
  };
  const [live] = translate(message).events;
  const [replayed] = normalize([message]);
  assert.equal(replayed.role, 'tool-result');
  assert.equal(replayed.text, 'Screenshot taken\n[image]');
  assert.equal(replayed.text, live.text);
  assert.equal(replayed.isError, live.isError);
});

test('replay shows another session\'s message as a card, as live does', () => {
  const stored = {
    type: 'user',
    uuid: 'u1',
    origin: { kind: 'peer', from: 'local_x', name: 'Next task' },
    message: { role: 'user', content: 'Another Claude session sent a message:\n<cross-session-message from="local_x" from-name="Next task">\nMove it.\n</cross-session-message>' },
  };
  const [live] = translate(stored, { busy: true }).events;
  const [turn] = normalize([stored]);
  assert.equal(live.text, 'Move it.');
  assert.equal(turn.role, 'user');
  assert.equal(turn.text, '');
  assert.deepEqual(turn.parts, [{ kind: 'peer', text: 'Move it.', name: 'Next task' }]);
});

test('replay keeps every task notification and tool result of one message, as live does', () => {
  const note = (id) => ({ type: 'text', text: `<task-notification><tool-use-id>${id}</tool-use-id><summary>s</summary></task-notification>` });
  const message = { type: 'user', message: { content: [note('a'), note('b'), { type: 'tool_result', tool_use_id: 't', content: 'ok' }] } };
  const live = translate(message).events.map((e) => e.kind);
  const replayed = normalize([message]).map((t) => t.role);
  assert.deepEqual(live, ['task-result', 'task-result', 'tool-result']);
  assert.deepEqual(replayed, live);
});

// A live event and the turn replay makes of the same thing, minus kind/role and lane.
const sameAs = (event, turn, role) => {
  const { kind, lane, ...liveRest } = event;
  const { role: turnRole, ...turnRest } = turn;
  assert.equal(turnRole, role);
  assert.deepEqual(turnRest, liveRest);
};

test('replay shows what a local command printed, as live does', () => {
  const live = only({ type: 'system', subtype: 'local_command_output', content: 'Reloaded 3 plugins' }).event;
  // The transcript stores it as subtype local_command, wrapped in a tag.
  const stored = { type: 'system', subtype: 'local_command', uuid: 'x', content: '<local-command-stdout>Reloaded 3 plugins</local-command-stdout>' };
  const turns = normalize([stored], { mainThreadOnly: true });
  assert.equal(turns.length, 1);
  sameAs(live, turns[0], 'command-output');
  // stderr too; an entry holding only the command line printed nothing.
  assert.equal(normalize([{ ...stored, content: '<local-command-stderr>nope</local-command-stderr>' }])[0].text, 'nope');
  assert.deepEqual(normalize([{ ...stored, content: '<command-name>/x</command-name><command-message>x</command-message>' }]), []);
  assert.deepEqual(normalize([{ ...stored, content: '<local-command-stdout></local-command-stdout>' }]), []);
});

test('replay explains a failed API call with the same notice live adds', () => {
  const failed = { type: 'assistant', uuid: 'e1', error: 'server_error', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error: 500' }] } };
  const [, notice] = translate(failed).events;
  assert.equal(notice.kind, 'notice');
  const turns = normalize([failed]);
  assert.deepEqual(turns.map((t) => t.role), ['assistant', 'notice']);
  sameAs(notice, turns[1], 'notice');
  assert.deepEqual(normalize([{ ...failed, error: 'no_such_code' }]).map((t) => t.role), ['assistant']);
});

test('replay shows the finished compaction card live showed, and keeps the summary', () => {
  const live = only({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'auto', pre_tokens: 182000, post_tokens: 24000, duration_ms: 34000 },
  }).event;
  // The transcript stores the metadata as compactMetadata, in camelCase.
  const boundary = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: 'cb',
    content: 'Conversation compacted',
    compactMetadata: { trigger: 'auto', preTokens: 182000, postTokens: 24000, durationMs: 34000, preservedSegment: {} },
  };
  const summary = { type: 'user', uuid: 's', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation…' } };
  const turns = normalize([boundary, summary], { mainThreadOnly: true });
  assert.deepEqual(turns.map((t) => t.role), ['compact', 'user']);
  sameAs(live, turns[0], 'compact');
  assert.equal(turns[1].parts[0].kind, 'compact');
});

test('other system entries stay out of replay', () => {
  assert.deepEqual(normalize([{ type: 'system', subtype: 'turn_duration', durationMs: 5 }, { type: 'system', subtype: 'constructor' }]), []);
});
