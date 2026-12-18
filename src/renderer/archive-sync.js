'use strict';
/*
 * Pure logic for following the SDK's archived flag. Sending a prompt in an
 * archived chat unarchives it in the SDK, but the listing may still carry the
 * old flag until the transcript is written. A chat unarchived here is held in
 * `pending` (key -> time) and wins over a stale listing until the listing
 * agrees, or the hold runs out.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ArchiveSync = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** How long a local unarchive outranks a listing that still says archived. */
  const HOLD_MS = 2 * 60 * 1000;

  /**
   * The archived set for a listing. `pending` is a Map key -> time and is
   * pruned in place: an entry goes once the listing agrees (not archived) or
   * the hold has run out.
   */
  function archivedFromListing(sessions, keyOf, pending, now = Date.now()) {
    const archived = new Set();
    for (const s of sessions) {
      const key = keyOf(s);
      if (!s.archivedInCli) {
        pending.delete(key);
        continue;
      }
      const at = pending.get(key);
      if (at !== undefined && now - at < HOLD_MS) continue;
      pending.delete(key);
      archived.add(key);
    }
    return archived;
  }

  return { HOLD_MS, archivedFromListing };
});
