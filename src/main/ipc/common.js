'use strict';
/**
 * How every IPC channel is answered.
 *
 * The renderer shows untrusted model output, so whatever it sends is checked,
 * and a handler must never throw at it: an exception reaches the page as an
 * unreadable "Error invoking remote method". Each channel goes through
 * `handle`, which gives the handler an object payload and turns any throw into
 * `{ ok: false, error, remedy? }`. Channels about a running chat go through
 * `onConv`, which also finds the chat or answers that it is gone.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProfileError } = require('../profiles');

/** The failure answer for an error: its message, and a remedy when it has one. */
function fail(err) {
  const payload = { ok: false, error: err?.message || String(err) };
  if (err instanceof ProfileError && err.remedy) payload.remedy = err.remedy;
  return payload;
}

const NOT_RUNNING = 'That chat is no longer running.';

/**
 * A handler made safe to expose: its payload is always an object, and a throw
 * or rejection comes back as fail(err).
 * @param {(payload: object) => any} fn
 */
function guarded(fn) {
  return async (payload) => {
    try {
      return await fn(payload && typeof payload === 'object' ? payload : {});
    } catch (err) {
      return fail(err);
    }
  };
}

/** Answer `channel` with `fn(payload)`, guarded. */
function handle(channel, fn) {
  const safe = guarded(fn);
  require('electron').ipcMain.handle(channel, (_event, payload) => safe(payload));
}

/**
 * The handler wrapper for channels about one running chat: `fn(conversation,
 * payload)`, or the standard failure when `payload.conversationId` names none.
 * @param {Map<string, object>} conversations
 */
function forConversation(conversations, fn) {
  return (payload) => {
    const conversation = conversations.get(payload.conversationId);
    if (!conversation) return { ok: false, error: NOT_RUNNING };
    return fn(conversation, payload);
  };
}

/** `handle` for a channel about one running chat (see forConversation). */
const onConv = (conversations, channel, fn) => handle(channel, forConversation(conversations, fn));

/** `ok` as an answer: `{ ok: true }`, or a failure saying `error`. */
const okOr = (ok, error) => (ok ? { ok: true } : { ok: false, error });

/**
 * A chat's folder may be gone (a deleted worktree or scratch folder). The CLI
 * cannot start in a missing directory — `spawn ENOENT` — so fall back to the
 * nearest folder above it that still exists.
 */
function existingDir(dir) {
  let at = typeof dir === 'string' && dir ? dir : os.homedir();
  while (at && !fs.existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return os.homedir();
    at = up;
  }
  return at || os.homedir();
}

/** `v` when it is a string of at most `max` characters, else undefined. '' passes: callers that need text test the result. */
const str = (v, max = 200) => (typeof v === 'string' && v.length <= max ? v : undefined);

/** True when `v` is absent (undefined or null) or a string of at most `max` characters. */
const maybeStr = (v, max = 200) => v === undefined || v === null || str(v, max) !== undefined;

/** `v` when it is one of `allowed`, else undefined. */
const oneOf = (v, allowed) => (allowed.includes(v) ? v : undefined);

/** Keep only the strings of a list the renderer sent. */
const strings = (list) => (Array.isArray(list) ? list.filter((n) => typeof n === 'string') : []);

module.exports = { fail, guarded, handle, forConversation, onConv, okOr, existingDir, strings, str, maybeStr, oneOf, NOT_RUNNING };
