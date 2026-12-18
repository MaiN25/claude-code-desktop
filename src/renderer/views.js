'use strict';
/*
 * What an event does to a background chat (a parked view): its status in
 * the sidebar, its held messages, whether its keep-alive timer restarts or
 * stops, and what to notify. chat.js bufferEvent applies the answer: the
 * timers, notifications and rendering stay there.
 *
 * Statuses: 'working', 'needs-you', 'done', 'error', and 'idle' for a kept
 * chat nothing is happening in. While another session's message is held
 * (view.holds), the chat shows 'needs-you' over its own status, which is
 * kept in view.underHold; the rules below run on that own status.
 *
 * No DOM, so the tests require it directly.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Views = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ASKS = new Set(['permission-request', 'sub-chat-proposal', 'mcp-elicitation']);

  /** What the person is asked, in a needs-you notification. */
  function askText(event) {
    if (event.kind === 'sub-chat-proposal') return 'start a sub-chat?';
    if (event.kind === 'mcp-elicitation') return `${event.server || 'a connector'} ${event.mode === 'url' ? 'asks you to sign in' : 'asks for details'}`;
    return event.toolName;
  }

  /**
   * The view after `event`, without changing it. `view` is a parked view:
   * { status, underHold, holds: Set, title, saved: { busy, queuedCount } }.
   * Returns { drop: true } when a kept idle chat's CLI ended on its own;
   * otherwise { status, underHold, holds, busy, queuedCount, timer, notify },
   * where timer is 'idle' or 'finished' (start that countdown afresh),
   * 'clear' (stop it) or null, and notify is { title, body } or null.
   */
  function nextViewState(view, event) {
    const s = view.saved || {};
    const holds = new Set(view.holds || []);
    let status = holds.size ? view.underHold ?? view.status : view.status;
    let busy = s.busy;
    let queuedCount = s.queuedCount;
    let timer = null;
    let notify = null;
    const kind = event.kind;

    // A kept chat's CLI ended on its own: nothing left to keep.
    if (kind === 'closed' && status === 'idle') return { drop: true };

    if (kind === 'background-tasks' && !(event.tasks || []).length && !busy && status === 'working') {
      // Parked only for its background tasks, and they ended with no turn
      // running: it is not working any more, so it leaves "Working…".
      status = 'done';
      timer = 'finished';
      notify = { title: 'Background tasks finished', body: view.title };
    }
    if (kind === 'turn-start' || kind === 'peer-message') {
      // Another session messaged it: it works in the background now. Busy stays
      // as it was, so the replay's peer-message opens the turn on screen.
      if (status !== 'needs-you') status = 'working';
      timer = 'clear';
    } else if (ASKS.has(kind)) {
      status = 'needs-you';
      notify = { title: 'Claude needs your OK', body: `${view.title}: ${askText(event)}` };
    } else if (kind === 'turn-end') {
      if (queuedCount > 0) {
        queuedCount -= 1;
      } else {
        // A kept chat another session woke ends like any parked chat: listed
        // as finished, badged and notified, then closed by the keep-idle time.
        status = event.isError ? 'error' : 'done';
        busy = false;
        if (status === 'done') timer = 'finished';
        notify = { title: event.isError ? 'Reply stopped with an error' : 'Reply finished', body: view.title };
      }
    } else if (kind === 'error' || kind === 'closed') {
      status = kind === 'error' ? 'error' : status === 'working' ? 'done' : status;
      busy = false;
    }

    // Held messages: 'peer-hold' comes again for the same holdId when its cause changes.
    if (kind === 'closed') holds.clear();
    if (kind === 'peer-hold') {
      if (!holds.has(event.holdId)) {
        holds.add(event.holdId);
        notify = { title: 'Claude needs your OK', body: `${view.title}: deliver a message from ${event.name || 'another session'}?` };
      }
    } else if (kind === 'peer-hold-settled' && holds.delete(event.holdId) && !holds.size) {
      // The last hold settled on a kept idle or finished chat: its countdown starts afresh.
      if (status === 'idle') timer = 'idle';
      else if (status === 'done') timer = 'finished';
    }

    let underHold = view.underHold;
    if (holds.size) {
      // A kept chat is not closed while a message waits for the person.
      underHold = status;
      status = 'needs-you';
      timer = 'clear';
    }
    return { status, underHold, holds, busy, queuedCount, timer, notify };
  }

  return { nextViewState };
});
