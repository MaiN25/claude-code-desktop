'use strict';
/**
 * One name per chat, used everywhere, given automatically.
 *
 * A chat has two names that used to drift apart: the sidebar title (the
 * transcript's custom title, which the sidebar's Rename writes) and Claude
 * Code's own session name in its live-session registry
 * (`<config>/sessions/<pid>.json`), the one other sessions see in ListAgents
 * and address with SendMessage. `Conversation.rename` sets both at once on a
 * running chat, through the CLI's `rename_session` control call.
 *
 * Who chose a name decides whether it may be replaced: a name the person
 * gave (here, with /rename in a terminal, in Claude Desktop) is never
 * replaced by an automatic one. The transcript does not record who chose its
 * custom title, so the app remembers the automatic names it gave
 * (`autoTitle` in ai-notes.json): any other custom title was someone's
 * choice. Claude Code's own nameSource 'user' counts as a choice too.
 *
 * When: after a chat's first reply in this run. That covers new chats and
 * chats opened from history alike; naming one on open would write its
 * transcript and move it to the top of Recent just for being looked at.
 * A chat the background titler already titled reuses that title for free.
 */

const notes = require('./notes');
const sessions = require('./sessions');
const links = require('./links');
const { loadPrefs } = require('./prefs');

/** Chats opened from history titled at once, at most: the rest wait for a later reply. */
const HISTORY_AT_ONCE = 3;

/**
 * True when someone chose this chat's name, so no automatic name may replace it.
 * @param {{ customTitle?: string|null, note?: object, liveSource?: string|null }} chat
 */
function nameChosen({ customTitle, note, liveSource } = {}) {
  if (liveSource === 'user' || note?.userNamed) return true;
  return Boolean(customTitle) && customTitle !== note?.autoTitle;
}

/**
 * What to do about a chat's name after a reply.
 * @returns {{ action: 'none', why: string } | { action: 'reuse', title: string } | { action: 'generate' }}
 */
function autoNamePlan({ autoTitles, customTitle, note, liveSource, now = Date.now() } = {}) {
  if (autoTitles === false) return { action: 'none', why: 'off' };
  if (nameChosen({ customTitle, note, liveSource })) return { action: 'none', why: 'chosen' };
  if (customTitle) return { action: 'none', why: 'named' };
  if (note?.title) return { action: 'reuse', title: note.title };
  if (notes.failedRecently(note, now)) return { action: 'none', why: 'failed' };
  return { action: 'generate' };
}

const defaults = {
  prefs: loadPrefs,
  note: (key) => notes.notes()[key],
  saveNote: notes.saveNote,
  customTitle: sessions.customTitle,
  liveSource: (profileId, pid) => links.liveName(profileId, pid)?.nameSource || null,
  renameStored: sessions.rename,
  titleOne: notes.titleOne,
  titlingCount: notes.titlingCount,
};

/**
 * Give a running chat its automatic name, unless it has one or the setting is
 * off. Resolves the name given, null, or 'later' when it should try again
 * at the next reply.
 * @param {import('./runner').Conversation} conv
 * @param {{ send: Function, deps?: object }} options
 */
async function autoName(conv, { send, deps = defaults }) {
  const { profileId, sessionId } = conv;
  if (!sessionId || conv.disposed || conv.userNamed) return null;
  const key = `${profileId}:${sessionId}`;
  const read = async () => ({
    autoTitles: deps.prefs().autoTitles,
    customTitle: await deps.customTitle(profileId, sessionId).catch(() => null),
    note: deps.note(key),
    liveSource: deps.liveSource(profileId, conv.pid),
  });
  const plan = autoNamePlan(await read());
  if (plan.action === 'none') return null;
  let title = plan.title;
  if (plan.action === 'generate') {
    if (conv.resume && deps.titlingCount() >= HISTORY_AT_ONCE) return 'later';
    const r = await deps.titleOne(profileId, sessionId);
    if (!r?.title) return null;
    send('spend', { usd: r.costUsd });
    title = r.title;
  }
  // The person may have renamed it while the title was written.
  if (conv.disposed || autoNamePlan(await read()).action === 'none') return null;
  const done = await conv.rename(title, 'model');
  // An SDK without the live rename: the transcript (sidebar) title only.
  if (done.unsupported) await deps.renameStored(profileId, sessionId, title);
  else if (!done.ok) return null;
  deps.saveNote(key, { title, autoTitle: title });
  send('sessions:changed');
  return title;
}

/** Chats whose name was already looked at in this run. */
const looked = new WeakSet();

/**
 * Called with each event of a running chat: the first reply that ends well
 * starts `autoName`, once per run. A chat that could not be named yet (a
 * failed turn, or too many history chats titling at once) tries again at its
 * next reply.
 */
function onChatEvent(conv, event, { send, deps = defaults }) {
  if (event.kind !== 'turn-end' || event.isError || looked.has(conv)) return;
  looked.add(conv);
  autoName(conv, { send, deps })
    .then((result) => {
      if (result === 'later') looked.delete(conv);
    })
    .catch((err) => console.error('[chat-names]', err.message));
}

/**
 * The person renamed a chat in the sidebar: rename its running CLI if there
 * is one (that also writes the transcript), else the stored transcript
 * through the SDK. Either way the name is theirs from now on.
 */
async function renameChat({ conversations, profileId, sessionId, title }) {
  const live = [...conversations.values()].find(
    (c) => !c.disposed && c.profileId === profileId && (c.sessionId === sessionId || c.resume === sessionId),
  );
  const done = live ? await live.rename(title, 'host') : { ok: false };
  if (!done.ok) await sessions.rename(profileId, sessionId, title);
  notes.saveNote(`${profileId}:${sessionId}`, { userNamed: true });
  return { live: Boolean(done.ok) };
}

module.exports = { nameChosen, autoNamePlan, autoName, onChatEvent, renameChat, HISTORY_AT_ONCE };
