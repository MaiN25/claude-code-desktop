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
const profiles = require('../profiles-store');
const { UserError } = require('../user-error');

/** The failure answer for an error: its message, and its remedy when it has one (ProfileError, ConfigError). */
function fail(err) {
  const payload = { ok: false, error: err?.message || String(err) };
  if (err instanceof UserError && err.remedy) payload.remedy = err.remedy;
  return payload;
}

/** The provider a target id names, null for `~` (~/.claude itself). Throws a message for the person when it names none. */
function providerOfTarget(id) {
  if (!id || id === '~') return null;
  if (typeof id !== 'string') throw new Error('Pick a provider.');
  const provider = profiles.getProvider(id);
  if (!provider) throw new Error(`Unknown provider "${id}".`);
  return provider;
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
 * `handle` for a channel about one running chat: `fn(conversation, payload)`,
 * or the standard failure when `payload.conversationId` names none.
 * @param {Map<string, object>} conversations
 */
function onConv(conversations, channel, fn) {
  handle(channel, (payload) => {
    const conversation = conversations.get(payload.conversationId);
    return conversation ? fn(conversation, payload) : { ok: false, error: NOT_RUNNING };
  });
}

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

module.exports = { providerOfTarget, fail, guarded, handle, onConv, okOr, existingDir, strings, str, maybeStr, oneOf, NOT_RUNNING };
