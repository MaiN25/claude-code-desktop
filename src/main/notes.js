'use strict';
/**
 * Titles and summaries a helper sub-agent wrote for chats, by
 * `profileId:sessionId`, and the background job that writes them. A note
 * also records who named the chat: `autoTitle` is the name the app gave it
 * automatically, `userNamed` that the person renamed it here (chat-names.js).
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

/** Chats being titled now, by key: a second ask for the same chat shares the first. */
const titling = new Map();
const TITLE_RECENT_MS = 14 * 24 * 3600 * 1000;
const TITLE_RETRY_MS = 24 * 3600 * 1000;

/** True when titling this chat failed less than a day ago: not worth paying for again yet. */
const failedRecently = (note, now = Date.now()) => Boolean(note?.titleFailedAt && now - note.titleFailedAt < TITLE_RETRY_MS);

/** How many chats are being titled right now. */
const titlingCount = () => titling.size;

/**
 * Title one chat with the helper sub-agent and save the note. Resolves
 * `{ title, summary, costUsd }`, or null when there was nothing to title or it
 * failed (recorded, so it is not retried for a day).
 */
function titleOne(profileId, sessionId) {
  const key = `${profileId}:${sessionId}`;
  if (titling.has(key)) return titling.get(key);
  const job = openingExcerpt(profileId, sessionId)
    .then((excerpt) => (excerpt ? subagents.titleChat({ profileId, excerpt }) : null))
    .then((r) => {
      if (!r?.title) {
        saveNote(key, { titleFailedAt: Date.now() });
        return null;
      }
      saveNote(key, { title: r.title, summary: r.summary });
      return r;
    })
    .catch((err) => {
      saveNote(key, { titleFailedAt: Date.now() });
      console.error('[titles]', err.message);
      return null;
    })
    .finally(() => titling.delete(key));
  titling.set(key, job);
  return job;
}

/**
 * S1, in the background: title the few recent chats that still have none.
 * Older chats keep their first prompt as title. `onTitled(result)` runs after
 * each title is saved, with its `costUsd`. Only the note is written: the
 * transcript and the CLI's session name get the title when the chat next
 * replies (chat-names.js), so listing never moves a chat up in Recent.
 */
function titleUntitled(list, { onTitled = () => {} } = {}) {
  const now = Date.now();
  const todo = list
    .filter((s) => s.titleSource === 'prompt' && now - (s.lastModified || 0) < TITLE_RECENT_MS)
    .filter((s) => {
      const note = notes()[`${s.profileId}:${s.sessionId}`];
      return !note?.title && !failedRecently(note, now);
    })
    .filter((s) => !titling.has(`${s.profileId}:${s.sessionId}`))
    .slice(0, 3);
  for (const s of todo) {
    titleOne(s.profileId, s.sessionId).then((r) => r && onTitled(r));
  }
}

module.exports = { notes, saveNote, applyNotes, titleOne, titleUntitled, titlingCount, failedRecently };
