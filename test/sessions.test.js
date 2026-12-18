'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { normalize } = require('../src/main/session-replay');
const { readTranscriptFile } = require('../src/main/session-files');

const user = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const assistant = (text) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

test('a reminder wrapped around real words keeps the words', () => {
  const turns = normalize([user('<system-reminder>be careful</system-reminder>\nwhat broke?')]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, 'what broke?');
  assert.deepEqual(turns[0].parts, [{ kind: 'text', text: 'what broke?' }]);
});

test('a message that is only a reminder is dropped', () => {
  assert.deepEqual(normalize([user('<system-reminder>just context</system-reminder>')]), []);
});

test('the output a slash command captured is not shown as something the user said', () => {
  const turns = normalize([
    user('run /compact'),
    assistant('compacting'),
    user('<local-command-stdout>Compacted </local-command-stdout>'),
  ]);
  assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant']);
  assert.equal(turns.at(-1).text, 'compacting');
});

test('caveats and empty background-task notices are plumbing too', () => {
  const plumbing = [
    user('<local-command-caveat>Caveat: the messages below…</local-command-caveat>'),
    user('<task-notification>agent finished</task-notification>'),
    user('<local-command-stderr>no such command</local-command-stderr>'),
  ];
  assert.deepEqual(normalize(plumbing), []);
});

test('pasted text is split off from the words around it', () => {
  const [turn] = normalize([user('have a look\n<pasted_content id="7a">one\ntwo</pasted_content>\nthoughts?')]);
  assert.deepEqual(turn.parts, [
    { kind: 'text', text: 'have a look' },
    { kind: 'paste', text: 'one\ntwo' },
    { kind: 'text', text: 'thoughts?' },
  ]);
  // Anything reading a turn's text still sees only what the user wrote.
  assert.equal(turn.text, 'have a look\nthoughts?');
});

test('a paste closes with its own id, the way the CLI really writes it', () => {
  // Not one of the 114 pastes in this history closes with a bare
  // `</pasted_content>`, so a strict closing tag matches nothing at all.
  const [turn] = normalize([user('json from the db\n<pasted_content id="aed1">{"max_s": 1}</pasted_content id="aed1">')]);
  assert.deepEqual(turn.parts, [
    { kind: 'text', text: 'json from the db' },
    { kind: 'paste', text: '{"max_s": 1}' },
  ]);
});

test('a bash line keeps its own output rather than a bubble of tags', () => {
  const [turn] = normalize([user(
    '<bash-input>aws s3 ls</bash-input><bash-stdout>NoCredentials</bash-stdout><bash-stderr></bash-stderr>',
  )]);
  assert.deepEqual(turn.parts, [{ kind: 'bash', text: 'aws s3 ls', output: 'NoCredentials' }]);
});

test('a message from another session is labelled, not inlined', () => {
  const [turn] = normalize([user('<cross-session-message from="peer">do the thing</cross-session-message>')]);
  assert.deepEqual(turn.parts, [{ kind: 'peer', text: 'do the thing' }]);
});

test('a compaction summary is labelled so it can be folded away', () => {
  const [turn] = normalize([user('This session is being continued from a previous conversation…')]);
  assert.equal(turn.parts[0].kind, 'compact');
});

test('a slash command reads as the line the user typed', () => {
  const turns = normalize([
    user('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'),
    user('<command-name>/loop</command-name>\n<command-args>5m check the deploy</command-args>'),
    user('<bash-input>ls -la</bash-input>'),
  ]);
  assert.deepEqual(turns.map((t) => t.parts[0]), [
    { kind: 'command', text: '/compact' },
    { kind: 'command', text: '/loop 5m check the deploy' },
    { kind: 'bash', text: 'ls -la', output: '' },
  ]);
});

test('a compacted chat replays the conversation, not just its last branch', async () => {
  // One file, two disjoint parentUuid branches: a chain walk sees only the
  // newest four entries, so the reader has to go by the file's own order.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-tx-'));
  const file = path.join(dir, 'session.jsonl');
  const lines = [];
  for (let i = 0; i < 50; i += 1) {
    lines.push(JSON.stringify({ type: 'user', uuid: `a${i}`, parentUuid: i ? `b${i - 1}` : null, message: { role: 'user', content: `q${i}` } }));
    lines.push(JSON.stringify({ type: 'assistant', uuid: `b${i}`, parentUuid: `a${i}`, message: { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] } }));
  }
  // The compaction starts a fresh branch with no parent.
  lines.push(JSON.stringify({ type: 'user', uuid: 'c0', parentUuid: null, isCompactSummary: true, message: { role: 'user', content: 'This session is being continued…' } }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  try {
    assert.equal((await readTranscriptFile(file)).length, 101);
    assert.equal((await readTranscriptFile(file, { limit: 10 })).length, 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the reader keeps command output and compaction entries, and no other system bookkeeping', async () => {
  const entries = [
    user('/reload-plugins'),
    { type: 'system', subtype: 'local_command', uuid: 'l', content: '<local-command-stdout>Reloaded</local-command-stdout>' },
    { type: 'system', subtype: 'compact_boundary', uuid: 'c', compactMetadata: { trigger: 'manual', preTokens: 9, postTokens: 1 } },
    { type: 'system', subtype: 'turn_duration', uuid: 'd', durationMs: 5 },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-tx-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  try {
    const kept = await readTranscriptFile(file);
    assert.deepEqual(kept.map((e) => e.subtype || e.type), ['user', 'local_command', 'compact_boundary']);
    assert.deepEqual(normalize(kept, { mainThreadOnly: true }).map((t) => t.role), ['user', 'command-output', 'compact']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subagent frames stay out of the main thread', async () => {
  const entries = [user('main question'), { ...assistant('sidechain chatter'), isSidechain: true }];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-tx-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  try {
    assert.equal((await readTranscriptFile(file)).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pasted image shows its file name, not the temp path it came from', () => {
  const [turn] = normalize(
    [user('look at this [Image: source: /private/tmp/claude-504/-Users-me-code/images/6.webp] please')],
    { mainThreadOnly: true },
  );

  assert.equal(turn.text, 'look at this [Image: 6.webp] please');
});

test('harness envelopes in the user turn never reach a bubble as raw tags', () => {
  const text = [
    '<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>',
    'ok carry on',
    '<fork-boilerplate>ignore this</fork-boilerplate>',
  ].join('\n');
  const [turn] = normalize([user(text)], { mainThreadOnly: true });

  assert.equal(turn.text, 'ok carry on');
  assert.deepEqual(turn.parts.map((p) => p.kind), ['text']);
});

test("a message from another agent is shown as the agent's words, without its bookkeeping", () => {
  const text = '<agent-message><task-id>a12</task-id><tool-use-id>t9</tool-use-id>'
    + '<summary>Reviewed the diff</summary><usage>12345</usage><duration_ms>8100</duration_ms>'
    + '</agent-message>';
  const [turn] = normalize([user(text)], { mainThreadOnly: true });

  assert.deepEqual(turn.parts, [{ kind: 'peer', text: 'Reviewed the diff' }]);
});

test('markup the person pasted survives — it is not harness machinery', () => {
  const text = 'why does <div class="row"><span>x</span></div> collapse?';
  const [turn] = normalize([user(text)], { mainThreadOnly: true });

  assert.equal(turn.text, text);
});

test('a chat started in this app is listed; headless runs are not', () => {
  const { isHeadlessRun } = require('../src/main/session-files');
  const line = (fields) => JSON.stringify({ type: 'user', parentUuid: null, userType: 'external', ...fields });
  // This app's chats run through the TypeScript SDK and say so in every entry.
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'sdk-ts' })}\n`), false);
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'claude-desktop' })}\n`), false);
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'cli' })}\n`), false);
  // `claude -p` and the Python SDK are scripts, not chats.
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'sdk-cli' })}\n`), true);
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'sdk-py' })}\n`), true);
  // With no entry point in the head, the tail decides.
  assert.equal(isHeadlessRun('{"type":"file-history-snapshot"}\n', `${line({ entrypoint: 'sdk-cli' })}\n`), true);
  // A session another session's tool started, and a daemon.
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'cli', nestedSession: true })}\n`), true);
  assert.equal(isHeadlessRun(`${line({ entrypoint: 'cli', sessionKind: 'daemon-worker' })}\n`), true);
  assert.equal(isHeadlessRun(''), false);
});
