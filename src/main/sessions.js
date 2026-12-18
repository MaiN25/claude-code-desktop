'use strict';
/**
 * Session browsing across both profiles, through the SDK.
 *
 * The SDK's session functions read the config directory named by
 * CLAUDE_CONFIG_DIR, so each call is wrapped in a serialized env swap. The
 * queue matters: two concurrent listings would otherwise race on one env var
 * and read the wrong profile's history.
 *
 * Replaying turns is session-replay.js, reading transcript files is
 * session-files.js, and text search is session-search.js.
 */

const profiles = require('./profiles-store');
const chats = require('./chats');
const { loadSdk, serial } = require('./sdk');
const { blocksOf } = require('./transcript-io');
const { normalize } = require('./session-replay');
const { readChatEntries, isHeadlessSession, MAX_ENTRIES } = require('./session-files');

const oneAtATime = serial();
/** Transcripts peeked at once when sorting chats from headless runs: a few files open, not hundreds. */
const PEEK_BATCH = 32;

/** Run `fn(sdk)` with CLAUDE_CONFIG_DIR pointed at `dir`, in the same one-at-a-time queue. */
function withConfigDir(dir, fn) {
  return oneAtATime(async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      return await fn(await loadSdk());
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
}

/** Run `fn(sdk)` with CLAUDE_CONFIG_DIR pointed at one profile, one call at a time. */
function withProfile(profileId, fn) {
  const dir = profiles.configDirFor(profileId);
  if (!dir) return Promise.reject(new Error(`Unknown provider "${profileId}".`));
  return withConfigDir(dir, fn);
}

/** Sessions for one profile, newest first, tagged with the profile they came from. */
async function listForProfile(profileId, { limit = 80 } = {}) {
  // Not the SDK's `includeProgrammatic: false`: that hides every chat started
  // in this app, since they run through the SDK. Headless runs are dropped
  // here instead (session-files.js `isHeadlessRun`).
  const listed = await withProfile(profileId, ({ listSessions }) =>
    listSessions({ limit, includeProgrammatic: true }),
  );
  const headless = new Set();
  for (let i = 0; i < listed.length; i += PEEK_BATCH) {
    const batch = listed.slice(i, i + PEEK_BATCH);
    const flags = await Promise.all(batch.map((s) => isHeadlessSession(profileId, s.sessionId)));
    batch.forEach((s, j) => flags[j] && headless.add(s.sessionId));
  }
  return listed
    .filter((s) => !headless.has(s.sessionId))
    .map((s) => ({
      profileId,
      sessionId: s.sessionId,
      // Claude Code's `summary` falls back to the latest prompt when it has
      // written no title of its own, so a title built on it changed with every
      // message. The first prompt never changes; S1 then gives it a real title.
      title: s.customTitle || s.firstPrompt || s.summary || 'Untitled',
      titleSource: s.customTitle ? 'custom' : 'prompt',
      lastModified: s.lastModified,
      cwd: s.cwd || null,
      gitBranch: s.gitBranch || null,
      // Needed to pick which leg of a collapsed chat holds the history.
      fileSize: s.fileSize || 0,
      // Set by the chat collapser from the Desktop store, so a chat archived
      // in Claude Desktop starts out archived here too.
      archivedInDesktop: false,
      // The SDK's own flag, shared with the CLI. A chat archived there is
      // listed as archived here rather than dropped.
      archivedInCli: s.archived === true,
    }));
}

/**
 * Merged, newest-first list across every profile, one row per conversation
 * rather than per transcript.
 *
 * A compaction or resume starts a fresh CLI session id, so the SDK reports each
 * leg of a long chat as its own session; collapsing them is what keeps one chat
 * from filling the sidebar with copies of itself.
 */
async function listAll({ limit = 80 } = {}) {
  // Providers sharing one config folder share one history: list it once.
  const wanted = profiles.uniqueByConfigDir(profiles.listProfiles().map((p) => p.id));
  const results = await Promise.all(
    wanted.map((p) =>
      listForProfile(p, { limit }).catch((err) => {
        console.error(`[sessions] listing ${p} failed:`, err.message);
        return [];
      }),
    ),
  );
  const flat = results.flat();
  try {
    const { legOf, meta } = chats.readChats();
    return chats.collapseLegs(flat, legOf, meta);
  } catch (err) {
    // A missing or unreadable desktop store must not cost you your history.
    console.error('[sessions] leg collapsing skipped:', err.message);
    return flat.sort((a, b) => b.lastModified - a.lastModified);
  }
}

/**
 * The whole conversation behind one sidebar row, as replayed turns. Every leg
 * of the chat is read from its file (session-files.js); only when no leg has a
 * file does it fall back to the SDK's own reader.
 */
async function transcript(profileId, sessionId) {
  const entries = await readChatEntries(profileId, sessionId);
  if (entries.length) return normalize(entries, { mainThreadOnly: true });
  const viaSdk = await withProfile(profileId, ({ getSessionMessages }) =>
    getSessionMessages(sessionId, { limit: MAX_ENTRIES }),
  );
  return normalize(viaSdk, { mainThreadOnly: true });
}

/** First readable line of a transcript, for a subsession label. */
function headline(message) {
  const text = blocksOf(message?.message?.content)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join(' ');
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Index every subagent of a session.
 *
 * Subagent frames are stored apart from the main transcript, and nesting is
 * expressed only through `parent_tool_use_id` — which may name a tool call that
 * lives inside another subagent. Returning the whole index lets the renderer
 * resolve the tree lazily: fetch one head per agent (cheap) rather than every
 * full transcript up front.
 */
function subagentIndex(profileId, sessionId) {
  return withProfile(profileId, async ({ listSubagents, getSubagentMessages }) => {
    const agentIds = await listSubagents(sessionId);
    const index = [];
    for (const agentId of agentIds) {
      try {
        const head = await getSubagentMessages(sessionId, agentId, { limit: 1 });
        index.push({
          agentId,
          parentToolUseId: head[0]?.parent_tool_use_id ?? null,
          parentAgentId: head[0]?.parent_agent_id ?? null,
          title: headline(head[0]) || 'Subsession',
        });
      } catch {
        index.push({ agentId, parentToolUseId: null, parentAgentId: null, title: 'Subsession' });
      }
    }
    return index;
  });
}

/** One subagent's own turns, fetched when its card is expanded. */
async function subagentTranscript(profileId, sessionId, agentId) {
  const messages = await withProfile(profileId, ({ getSubagentMessages }) =>
    getSubagentMessages(sessionId, agentId, { limit: 400 }),
  );
  return normalize(messages);
}

function rename(profileId, sessionId, title) {
  return withProfile(profileId, ({ renameSession }) => renameSession(sessionId, title));
}

/** The title someone gave this chat (the transcript's custom title), or null. */
async function customTitle(profileId, sessionId) {
  const info = await withProfile(profileId, ({ getSessionInfo }) => getSessionInfo(sessionId));
  return info?.customTitle || null;
}

function remove(profileId, sessionId) {
  return withProfile(profileId, ({ deleteSession }) => deleteSession(sessionId));
}

/**
 * Archive or unarchive a chat through the SDK, so the CLI and this app agree.
 * Every leg of a collapsed chat is marked; a leg whose transcript is gone is
 * skipped, and it is an error only when none could be marked. The SDK also
 * unarchives a chat itself when a prompt is sent in it.
 */
async function setArchived(profileId, sessionId, archived) {
  let legs = [sessionId];
  try {
    const { legOf } = chats.readChats();
    legs = chats.chainLegs(sessionId, legOf);
  } catch {
    // No desktop store: the chat is just this session.
  }
  if (!legs.includes(sessionId)) legs.push(sessionId);
  let done = 0;
  let lastError = null;
  for (const leg of legs) {
    try {
      await withProfile(profileId, ({ archiveSession, unarchiveSession }) => (archived ? archiveSession : unarchiveSession)(leg));
      done += 1;
    } catch (err) {
      lastError = err;
    }
  }
  if (!done && lastError) throw lastError;
}

/**
 * One-time move of the app's old archive list into the SDK flag. Keys are
 * `profileId:sessionId`. Returns the keys that could not be moved for a reason
 * other than the chat being gone, so the caller keeps only those.
 */
async function migrateArchived(keys) {
  const kept = [];
  for (const key of keys) {
    const i = String(key).indexOf(':');
    if (i <= 0) continue;
    try {
      await setArchived(key.slice(0, i), key.slice(i + 1), true);
    } catch (err) {
      if (!/not found/i.test(err.message || '')) kept.push(key);
    }
  }
  return kept;
}

/** A new chat holding this one's history up to (and including) `upTo`. */
function fork(profileId, sessionId, { upTo, title } = {}) {
  return withProfile(profileId, ({ forkSession }) => forkSession(sessionId, { ...(upTo ? { upToMessageId: upTo } : {}), ...(title ? { title } : {}) }));
}

module.exports = {
  listAll,
  listForProfile,
  transcript,
  subagentIndex,
  subagentTranscript,
  rename,
  customTitle,
  remove,
  setArchived,
  migrateArchived,
  fork,
  withConfigDir,
};
