'use strict';
/*
 * Pure logic for a chat that has been sent but is not on disk yet. The sidebar
 * lists session files, and the SDK writes one only after its first entry, so a
 * new chat's row used to appear a moment after the message. A pending row is
 * added when the message is sent and held until the listing carries the same
 * session id (or the hold runs out), so the disk row replaces it in place.
 * Before the CLI reports its session id the row is keyed `pending-<conversationId>`.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PendingChats = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** How long a row waits for its file before it is dropped (a chat that never wrote one). */
  const HOLD_MS = 2 * 60 * 1000;
  const PREFIX = 'pending-';

  const isPending = (session) => Boolean(session && session.pending);

  /** The listing's title for an untitled chat: its first prompt, so the swap does not rename the row. */
  function titleFor(text) {
    const line = String(text || '').replace(/\s+/g, ' ').trim();
    return line ? line.slice(0, 200) : 'Untitled';
  }

  /** A sidebar row for a chat just sent. `sessionId` is the real id when already known. */
  function makeRow({ profileId, conversationId, sessionId, text, cwd, now }) {
    return {
      profileId,
      sessionId: sessionId || PREFIX + conversationId,
      conversationId,
      pending: true,
      title: titleFor(text),
      titleSource: 'prompt',
      lastModified: now,
      cwd: cwd || null,
      gitBranch: null,
      fileSize: 0,
      archivedInDesktop: false,
      archivedInCli: false,
    };
  }

  /** The CLI reported its session id for a conversation: re-key its row to the real one. */
  function adoptSessionId(pending, conversationId, sessionId) {
    for (const row of pending) if (row.conversationId === conversationId) row.sessionId = sessionId;
  }

  /**
   * The listing plus the rows still waiting for their file. Returns the merged
   * list (newest first) and the pending rows that remain.
   */
  function merge(listed, pending, now) {
    const have = new Set(listed.map((s) => `${s.profileId}:${s.sessionId}`));
    const keep = pending.filter((row) => !have.has(`${row.profileId}:${row.sessionId}`) && now - row.lastModified < HOLD_MS);
    const sessions = keep.length ? [...listed, ...keep].sort((a, b) => b.lastModified - a.lastModified) : listed;
    return { sessions, pending: keep };
  }

  return { HOLD_MS, PREFIX, isPending, titleFor, makeRow, adoptSessionId, merge };
});
