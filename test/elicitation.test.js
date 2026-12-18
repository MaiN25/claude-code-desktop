'use strict';
/*
 * MCP elicitation: what the card is shown (http(s) links only, primitive
 * form fields only), how a form answer is checked, the wait for an answer,
 * cancel on stop or withdraw, and conv:elicitation's input checks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-elicitation-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

const handlers = new Map();
const fakeElectron = { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } };
const load = Module._load;
Module._load = function loadWithFakeElectron(request, ...rest) {
  return request === 'electron' ? fakeElectron : load.call(this, request, ...rest);
};

const { Conversation } = require('../src/main/runner');
const { elicitationOf, elicitationContentOf } = require('../src/main/sdk-shapes');
const { NOT_RUNNING } = require('../src/main/ipc/common');

const conversations = new Map();
require('../src/main/ipc/conv').register({ conversations, send() {} });
const call = (payload) => handlers.get('conv:elicitation')(null, payload);

test('a URL request keeps only an http(s) link', () => {
  const ok = elicitationOf({ serverName: 'jira', mode: 'url', message: 'Sign in', url: 'https://auth.example.com/authorize?x=1' });
  assert.deepEqual(ok, { server: 'jira', mode: 'url', message: 'Sign in', title: null, url: 'https://auth.example.com/authorize?x=1', fields: null });
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'smb://host/share', 'not a url', 42, undefined]) {
    assert.equal(elicitationOf({ serverName: 's', mode: 'url', url }).url, null, String(url));
  }
});

test('a form request lists primitive fields and refuses nested ones', () => {
  const shown = elicitationOf({
    serverName: 'db',
    message: 'Details',
    requestedSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', title: 'Your name' },
        age: { type: 'integer' },
        ok: { type: 'boolean', default: true },
        tier: { type: 'string', enum: ['a', 'b'], enumNames: ['A', 'B'] },
        pick: { oneOf: [{ const: 'x', title: 'Ex' }] },
      },
    },
  });
  assert.equal(shown.mode, 'form');
  assert.equal(shown.url, null);
  assert.deepEqual(shown.fields.map((f) => [f.name, f.type, f.required]), [
    ['name', 'string', true], ['age', 'integer', false], ['ok', 'boolean', false], ['tier', 'enum', false], ['pick', 'enum', false],
  ]);
  assert.equal(shown.fields[0].title, 'Your name');
  assert.equal(shown.fields[2].default, true);
  assert.deepEqual(shown.fields[3].options, [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]);
  assert.equal(elicitationOf({ requestedSchema: { properties: { list: { type: 'array' } } } }).fields, null);
  assert.deepEqual(elicitationOf({}).fields, []);
});

test('a form answer is checked against its fields', () => {
  const { fields } = elicitationOf({
    requestedSchema: { required: ['name'], properties: { name: { type: 'string' }, n: { type: 'integer' }, ok: { type: 'boolean' }, tier: { type: 'string', enum: ['a'] } } },
  });
  assert.deepEqual(elicitationContentOf(fields, { name: 'x', n: '3', ok: false, tier: 'a', extra: 1 }), { content: { name: 'x', n: 3, ok: false, tier: 'a' } });
  assert.deepEqual(elicitationContentOf(fields, { name: 'x', n: '' }), { content: { name: 'x' } });
  assert.match(elicitationContentOf(fields, {}).error, /required/);
  assert.match(elicitationContentOf(fields, { name: 'x', n: '1.5' }).error, /whole number/);
  assert.match(elicitationContentOf(fields, { name: 'x', ok: 'yes' }).error, /yes or no/);
  assert.match(elicitationContentOf(fields, { name: 'x', tier: 'z' }).error, /choices/);
  assert.match(elicitationContentOf(null, {}).error, /cannot be answered/);
});

/** A chat whose SDK options are captured, so onElicitation can be called as the SDK would. */
function chat() {
  const events = [];
  const c = new Conversation({ profileId: 'ai', cwd: data, emit: (e) => events.push(e) });
  return { c, events };
}

test('a URL request waits for the card and is accepted', async () => {
  const { c, events } = chat();
  const answer = c.askElicitation({ serverName: 'jira', mode: 'url', message: 'Sign in', url: 'https://a.example/x' }, { signal: new AbortController().signal });
  const shown = events.find((e) => e.kind === 'mcp-elicitation');
  assert.equal(shown.server, 'jira');
  assert.equal(shown.url, 'https://a.example/x');
  assert.deepEqual(c.respondToElicitation(shown.requestId, { action: 'accept', content: { ignored: 1 } }), { ok: true });
  assert.deepEqual(await answer, { action: 'accept' });
  assert.equal(c.respondToElicitation(shown.requestId, { action: 'accept' }).ok, false);
});

test('a form keeps waiting on a bad answer and takes a good one', async () => {
  const { c, events } = chat();
  const answer = c.askElicitation({ serverName: 'db', requestedSchema: { required: ['n'], properties: { n: { type: 'number' } } } }, {});
  const { requestId } = events.find((e) => e.kind === 'mcp-elicitation');
  assert.match(c.respondToElicitation(requestId, { action: 'accept', content: {} }).error, /required/);
  assert.deepEqual(c.respondToElicitation(requestId, { action: 'accept', content: { n: '2' } }), { ok: true });
  assert.deepEqual(await answer, { action: 'accept', content: { n: 2 } });
});

test('decline, a withdrawal and a stop each settle the request', async () => {
  const { c, events } = chat();
  const declined = c.askElicitation({ serverName: 's', requestedSchema: {} }, {});
  c.respondToElicitation(events.at(-1).requestId, { action: 'decline' });
  assert.deepEqual(await declined, { action: 'decline' });

  const ctl = new AbortController();
  const withdrawn = c.askElicitation({ serverName: 's', mode: 'url', url: 'https://a.example' }, { signal: ctl.signal });
  const id = events.at(-1).requestId;
  ctl.abort();
  assert.deepEqual(await withdrawn, { action: 'cancel' });
  assert.deepEqual(events.at(-1), { conversationId: c.id, kind: 'mcp-elicitation-settled', requestId: id, text: 'No longer waiting: the connector withdrew it.' });

  const stopped = c.askElicitation({ serverName: 's', mode: 'url', url: 'https://a.example' }, {});
  await c.interrupt();
  assert.deepEqual(await stopped, { action: 'cancel' });
  assert.equal(c.pendingElicitations.size, 0);

  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await c.askElicitation({ serverName: 's' }, { signal: aborted.signal }), { action: 'cancel' });
});

test('conv:elicitation checks its input before asking the chat', async () => {
  const asked = [];
  conversations.set('c1', { respondToElicitation: (id, answer) => (asked.push([id, answer]), { ok: true }) });
  try {
    assert.deepEqual(await call({ conversationId: 'gone', requestId: 'r', action: 'accept' }), { ok: false, error: NOT_RUNNING });
    for (const bad of [{}, { requestId: 7, action: 'accept' }, { requestId: 'r', action: 'allow' }, { requestId: 'r', action: 'accept', content: [1] }, { requestId: 'r', action: 'accept', content: 'x' }]) {
      assert.equal((await call({ conversationId: 'c1', ...bad })).ok, false, JSON.stringify(bad));
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(await call({ conversationId: 'c1', requestId: 'r', action: 'accept', content: { a: 1 } }), { ok: true });
    assert.deepEqual(asked, [['r', { action: 'accept', content: { a: 1 } }]]);
  } finally {
    conversations.delete('c1');
  }
});
