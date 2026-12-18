'use strict';
/* Background chats: what each event does to a parked view's status, holds, timer and notification. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { nextViewState } = require('../src/renderer/views');

const view = (status, { holds, underHold, busy = false, queuedCount = 0 } = {}) => ({
  status,
  underHold,
  holds: holds ? new Set(holds) : undefined,
  title: 'My chat',
  saved: { busy, queuedCount },
});

test('an event leaves the view it reads untouched', () => {
  const v = view('needs-you', { holds: ['h1'], underHold: 'working', busy: true });
  nextViewState(v, { kind: 'closed' });
  assert.equal(v.status, 'needs-you');
  assert.deepEqual([...v.holds], ['h1']);
  assert.equal(v.saved.busy, true);
});

test('an event with no rule keeps everything as it was', () => {
  const r = nextViewState(view('working', { busy: true, queuedCount: 2 }), { kind: 'delta', text: 'x' });
  assert.deepEqual(r, { status: 'working', underHold: undefined, holds: new Set(), busy: true, queuedCount: 2, timer: null, notify: null });
});

test('a kept idle chat whose CLI closes is dropped, even with a hold waiting', () => {
  assert.deepEqual(nextViewState(view('idle'), { kind: 'closed' }), { drop: true });
  assert.deepEqual(nextViewState(view('needs-you', { holds: ['h'], underHold: 'idle' }), { kind: 'closed' }), { drop: true });
});

test('background tasks ending with no turn running finish a working chat', () => {
  const r = nextViewState(view('working'), { kind: 'background-tasks', tasks: [] });
  assert.equal(r.status, 'done');
  assert.equal(r.timer, 'finished');
  assert.deepEqual(r.notify, { title: 'Background tasks finished', body: 'My chat' });
  // A missing list counts as empty.
  assert.equal(nextViewState(view('working'), { kind: 'background-tasks' }).status, 'done');
});

test('background tasks still running, a turn still busy, or a chat not working: no change', () => {
  for (const [v, tasks] of [
    [view('working'), [{ id: 't' }]],
    [view('working', { busy: true }), []],
    [view('idle'), []],
    [view('done'), []],
    [view('needs-you'), []],
  ]) {
    const r = nextViewState(v, { kind: 'background-tasks', tasks });
    assert.equal(r.status, v.status);
    assert.equal(r.timer, null);
    assert.equal(r.notify, null);
  }
});

test('a turn start or peer message sets a chat working and stops its countdown', () => {
  for (const kind of ['turn-start', 'peer-message']) {
    for (const status of ['idle', 'done', 'error', 'working']) {
      const r = nextViewState(view(status, { busy: false }), { kind });
      assert.equal(r.status, 'working', `${kind} on ${status}`);
      assert.equal(r.timer, 'clear');
      assert.equal(r.busy, false, 'busy stays for the replay to open the turn');
      assert.equal(r.notify, null);
    }
  }
});

test('a turn start does not hide a question waiting for you', () => {
  const r = nextViewState(view('needs-you'), { kind: 'turn-start' });
  assert.equal(r.status, 'needs-you');
  assert.equal(r.timer, 'clear');
});

test('a permission request, sub-chat proposal or connector question needs you, and says what', () => {
  const cases = [
    [{ kind: 'permission-request', toolName: 'Bash' }, 'My chat: Bash'],
    [{ kind: 'sub-chat-proposal' }, 'My chat: start a sub-chat?'],
    [{ kind: 'mcp-elicitation', server: 'jira', mode: 'url' }, 'My chat: jira asks you to sign in'],
    [{ kind: 'mcp-elicitation', server: 'jira', mode: 'form' }, 'My chat: jira asks for details'],
    [{ kind: 'mcp-elicitation' }, 'My chat: a connector asks for details'],
  ];
  for (const [event, body] of cases) {
    const r = nextViewState(view('working'), event);
    assert.equal(r.status, 'needs-you');
    assert.equal(r.timer, null);
    assert.deepEqual(r.notify, { title: 'Claude needs your OK', body });
  }
});

test('a turn end with a message queued starts that one: one fewer queued, still working', () => {
  const r = nextViewState(view('working', { busy: true, queuedCount: 2 }), { kind: 'turn-end', isError: true });
  assert.equal(r.status, 'working');
  assert.equal(r.queuedCount, 1);
  assert.equal(r.busy, true);
  assert.equal(r.timer, null);
  assert.equal(r.notify, null);
});

test('a turn end finishes the chat, or stops it with an error', () => {
  const done = nextViewState(view('working', { busy: true }), { kind: 'turn-end' });
  assert.equal(done.status, 'done');
  assert.equal(done.busy, false);
  assert.equal(done.timer, 'finished');
  assert.deepEqual(done.notify, { title: 'Reply finished', body: 'My chat' });

  const failed = nextViewState(view('working', { busy: true }), { kind: 'turn-end', isError: true });
  assert.equal(failed.status, 'error');
  assert.equal(failed.busy, false);
  assert.equal(failed.timer, null);
  assert.deepEqual(failed.notify, { title: 'Reply stopped with an error', body: 'My chat' });
});

test('a kept idle chat another session woke ends like any parked chat', () => {
  const woke = nextViewState(view('idle'), { kind: 'peer-message' });
  const r = nextViewState(view(woke.status, { busy: true }), { kind: 'turn-end' });
  assert.equal(r.status, 'done');
  assert.equal(r.timer, 'finished');
});

test('an error stops the chat; a close finishes a working one and keeps any other status', () => {
  const err = nextViewState(view('done', { busy: true }), { kind: 'error', text: 'x' });
  assert.equal(err.status, 'error');
  assert.equal(err.busy, false);
  assert.equal(err.timer, null);
  assert.equal(err.notify, null);
  for (const [from, to] of [['working', 'done'], ['done', 'done'], ['error', 'error'], ['needs-you', 'needs-you']]) {
    const r = nextViewState(view(from, { busy: true }), { kind: 'closed' });
    assert.equal(r.status, to, `closed on ${from}`);
    assert.equal(r.busy, false);
    assert.equal(r.timer, null);
  }
});

test('a held message shows the chat as needing you over its own status, and stops its countdown', () => {
  const r = nextViewState(view('done'), { kind: 'peer-hold', holdId: 'h1', name: 'Other chat' });
  assert.equal(r.status, 'needs-you');
  assert.equal(r.underHold, 'done');
  assert.deepEqual([...r.holds], ['h1']);
  assert.equal(r.timer, 'clear');
  assert.deepEqual(r.notify, { title: 'Claude needs your OK', body: 'My chat: deliver a message from Other chat?' });
  const unnamed = nextViewState(view('idle'), { kind: 'peer-hold', holdId: 'h1' });
  assert.equal(unnamed.notify.body, 'My chat: deliver a message from another session?');
});

test('the same hold sent again is not notified twice', () => {
  const r = nextViewState(view('needs-you', { holds: ['h1'], underHold: 'done' }), { kind: 'peer-hold', holdId: 'h1' });
  assert.equal(r.notify, null);
  assert.equal(r.status, 'needs-you');
  assert.equal(r.underHold, 'done');
  assert.deepEqual([...r.holds], ['h1']);
});

test('events under a hold run on the chat\'s own status', () => {
  // The turn ends while the hold waits: own status becomes done, still shown as needing you, no countdown.
  const r = nextViewState(view('needs-you', { holds: ['h1'], underHold: 'working', busy: true }), { kind: 'turn-end' });
  assert.equal(r.status, 'needs-you');
  assert.equal(r.underHold, 'done');
  assert.equal(r.timer, 'clear');
  assert.equal(r.notify.title, 'Reply finished');
  // Background tasks ending also finish it underneath.
  const bg = nextViewState(view('needs-you', { holds: ['h1'], underHold: 'working' }), { kind: 'background-tasks', tasks: [] });
  assert.equal(bg.underHold, 'done');
  assert.equal(bg.status, 'needs-you');
  assert.equal(bg.timer, 'clear');
  // A view parked with holds and no underHold keeps its status.
  const plain = nextViewState(view('working', { holds: ['h1'] }), { kind: 'delta' });
  assert.equal(plain.underHold, 'working');
});

test('the last hold settling restores the own status and restarts an idle or finished countdown', () => {
  for (const [own, timer] of [['idle', 'idle'], ['done', 'finished'], ['working', null], ['error', null]]) {
    const r = nextViewState(view('needs-you', { holds: ['h1'], underHold: own }), { kind: 'peer-hold-settled', holdId: 'h1' });
    assert.equal(r.status, own);
    assert.equal(r.holds.size, 0);
    assert.equal(r.timer, timer, `settled on ${own}`);
  }
});

test('a hold settling with others still waiting, or one not known, changes nothing', () => {
  const more = nextViewState(view('needs-you', { holds: ['h1', 'h2'], underHold: 'idle' }), { kind: 'peer-hold-settled', holdId: 'h1' });
  assert.equal(more.status, 'needs-you');
  assert.deepEqual([...more.holds], ['h2']);
  assert.equal(more.timer, 'clear');
  const unknown = nextViewState(view('idle'), { kind: 'peer-hold-settled', holdId: 'zz' });
  assert.equal(unknown.status, 'idle');
  assert.equal(unknown.timer, null);
});

test('a close clears every hold', () => {
  const r = nextViewState(view('needs-you', { holds: ['h1', 'h2'], underHold: 'working', busy: true }), { kind: 'closed' });
  assert.equal(r.holds.size, 0);
  assert.equal(r.status, 'done');
  assert.equal(r.busy, false);
  assert.equal(r.timer, null);
});
