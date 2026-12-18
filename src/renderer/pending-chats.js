'use strict';
/*
 * Pure logic for the sidebar row of a chat that is live here but not in the
 * disk listing yet. The listing reads session files, which the SDK writes only
 * after its first entry, so a new chat's row used to wait for its file. Rows
 * are derived each time the sidebar is built from the live conversations (the
 * open one and the parked ones), never stored: once the listing carries the
 * session id the real row wins, and a closed conversation just stops
 * contributing. Matching is on the session id alone, because providers sharing
 * one config folder are listed once, under the first of them.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PendingChats = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const PREFIX = 'pending-';

  /** The listing's title for an untitled chat: its first prompt, so the swap does not rename the row. */
  function titleFor(text) {
    const line = String(text || '').replace(/\s+/g, ' ').trim();
    return line ? line.slice(0, 200) : 'Untitled';
  }

  /**
   * `live` is [{ profileId, conversationId, sessionId|null, text, at, cwd }],
   * one per live conversation that has sent its first message. Returns the
   * listing plus a synthetic row for each one the listing does not have,
   * newest first.
   */
  function withLiveChats(listed, live) {
    const have = new Set(listed.map((s) => s.sessionId));
    const extra = [];
    for (const c of live) {
      if (c.sessionId && have.has(c.sessionId)) continue;
      extra.push({
        profileId: c.profileId,
        sessionId: c.sessionId || PREFIX + c.conversationId,
        conversationId: c.conversationId,
        synthetic: true,
        title: titleFor(c.text),
        titleSource: 'prompt',
        lastModified: c.at,
        cwd: c.cwd || null,
        gitBranch: null,
        fileSize: 0,
        archivedInDesktop: false,
        archivedInCli: false,
      });
    }
    return extra.length ? [...listed, ...extra].sort((a, b) => b.lastModified - a.lastModified) : listed;
  }

  return { PREFIX, titleFor, withLiveChats };
});
