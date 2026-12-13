'use strict';
const test = require('node:test');
const assert = require('node:assert');
const subChats = require('../src/main/sub-chats');

function harness() {
  const events = [];
  return { events, proposals: new subChats.Proposals((e) => events.push(e)) };
}

test('a proposal waits for the choice and tells Claude what happened', async () => {
  const { events, proposals } = harness();
  const waiting = proposals.propose({ title: '  Fix login  ', brief: 'Do the thing.' });
  assert.equal(events.length, 1);
  const shown = events[0];
  assert.equal(shown.kind, 'sub-chat-proposal');
  assert.equal(shown.title, 'Fix login');
  assert.equal(shown.brief, 'Do the thing.');

  assert.equal(proposals.respond(shown.requestId, 'start', 'Fix the login page'), true);
  const result = await waiting;
  assert.equal(result.isError, false);
  assert.match(result.text, /"Fix the login page" as its own chat/);
  assert.match(result.text, /Do not do that work/);
  // Answered once only.
  assert.equal(proposals.respond(shown.requestId, 'here'), false);
});

test('Keep here, and anything that is not start, means do it in this chat', async () => {
  const { events, proposals } = harness();
  const waiting = proposals.propose({ title: 't', brief: 'b' });
  assert.equal(proposals.respond(events[0].requestId, 'whatever'), true);
  assert.match((await waiting).text, /keep this work in this chat/);
});

test('an empty brief is refused without showing a card', async () => {
  const { events, proposals } = harness();
  const result = await proposals.propose({ title: 'x', brief: '   ' });
  assert.equal(result.isError, true);
  assert.equal(events.length, 0);
});

test('a stop or a cancelled call dismisses the card and the waiting call', async () => {
  const { events, proposals } = harness();
  const first = proposals.propose({ title: 'a', brief: 'b' });
  const controller = new AbortController();
  const second = proposals.propose({ title: 'c', brief: 'd' }, controller.signal);
  controller.abort();
  assert.match((await second).text, /dismissed/);
  proposals.dismissAll();
  assert.match((await first).text, /dismissed/);
  const settled = events.filter((e) => e.kind === 'sub-chat-settled').map((e) => e.requestId);
  assert.deepEqual(settled.sort(), [events[0].requestId, events[1].requestId].sort());
});

test('long titles and briefs are cut, a missing title gets a default', async () => {
  const { events, proposals } = harness();
  proposals.propose({ brief: 'x'.repeat(subChats.MAX_BRIEF + 50) });
  assert.equal(events[0].title, 'Sub-chat');
  assert.equal(events[0].brief.length, subChats.MAX_BRIEF);
  proposals.dismissAll();
});

test('the in-process server exposes one tool under the advertised id', async () => {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { z } = await import('zod');
  const server = subChats.buildServer(sdk, z, harness().proposals);
  assert.equal(server.type, 'sdk');
  assert.equal(server.name, subChats.SERVER);
  assert.equal(subChats.TOOL_ID, `mcp__${subChats.SERVER}__${subChats.TOOL}`);
  assert.match(subChats.GUIDANCE, new RegExp(subChats.TOOL_ID));
});
