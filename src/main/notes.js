'use strict';
/**
 * Titles and summaries a helper sub-agent wrote for chats, by
 * `profileId:sessionId`, and the background job that writes them.
 *
 * They are kept in the app's own `ai-notes.json`, never written into Claude
 * Code's session store, which belongs to the CLI. Titling costs money, so it
 * is held back on purpose: only a few recent chats at a time, and a failed
 * attempt is not retried for a day, so a refresh never turns into a loop of
 * paid calls.
 */

const path = require('node:path');
const { cachedJson } = require('./json-file');
const { dataDir } = require('./platform');
const { openingExcerpt } = require('./session-search');
const subagents = require('./subagents');

const NOTES_FILE = () => path.join(dataDir(), 'ai-notes.json');

const store = cachedJson(NOTES_FILE, () => ({}), {
  onWriteError: (err) => console.error('[ai-notes] save failed:', err.message),
});

/** Every note, read once. */
const notes = () => store.get();

/** Merge `note` into the one kept under `key`, and save. */
function saveNote(key, note) {
  store.update((all) => {
    all[key] = { ...all[key], ...note, at: Date.now() };
  });
}

/** Put notes on listed chats: the summary, and the title where the row only has its first prompt. */
function applyNotes(list) {
  for (const s of list) {
    const note = notes()[`${s.profileId}:${s.sessionId}`];
    if (!note) continue;
    if (note.summary) s.aiSummary = note.summary;
    if (s.titleSource === 'prompt' && note.title) s.title = note.title;
  }
  return list;
}

const titling = new Set();
const TITLE_RECENT_MS = 14 * 24 * 3600 * 1000;
const TITLE_RETRY_MS = 24 * 3600 * 1000;

/**
 * S1, in the background: title the few recent chats that still have none.
 * Older chats keep their first prompt as title. `onTitled(result)` runs after
 * each title is saved, with its `costUsd`.
 */
function titleUntitled(list, { onTitled = () => {} } = {}) {
  const now = Date.now();
  const todo = list
    .filter((s) => s.titleSource === 'prompt' && now - (s.lastModified || 0) < TITLE_RECENT_MS)
    .filter((s) => {
      const note = notes()[`${s.profileId}:${s.sessionId}`];
      return !note?.title && !(note?.titleFailedAt && now - note.titleFailedAt < TITLE_RETRY_MS);
    })
    .filter((s) => !titling.has(`${s.profileId}:${s.sessionId}`))
    .slice(0, 3);
  for (const s of todo) {
    const key = `${s.profileId}:${s.sessionId}`;
    titling.add(key);
    openingExcerpt(s.profileId, s.sessionId)
      .then((excerpt) => (excerpt ? subagents.titleChat({ profileId: s.profileId, excerpt }) : null))
      .then((r) => {
        if (!r?.title) {
          saveNote(key, { titleFailedAt: Date.now() });
          return;
        }
        saveNote(key, { title: r.title, summary: r.summary });
        onTitled(r);
      })
      .catch((err) => {
        saveNote(key, { titleFailedAt: Date.now() });
        console.error('[titles]', err.message);
      })
      .finally(() => titling.delete(key));
  }
}

module.exports = { notes, saveNote, applyNotes, titleUntitled };
