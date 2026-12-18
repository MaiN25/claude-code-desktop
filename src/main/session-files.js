'use strict';
/**
 * A chat's transcript files, read straight from disk.
 *
 * A sidebar row is a chat, not one file: each compaction or resume starts a new
 * CLI session and a new file. This finds every leg's file, reads the
 * conversation entries out of them, and merges the legs into one history.
 * Reading the files directly, rather than through the SDK, is what survives a
 * compaction (see `readTranscriptFile`).
 */

const fs = require('node:fs');

const profiles = require('./profiles-store');
const chats = require('./chats');
const { transcriptFile } = require('./transcript-io');

/** The transcript file for a session, or null. */
const transcriptPath = (profileId, sessionId) => transcriptFile(profiles.configDirFor(profileId), sessionId);

/** Each leg of a chat that has a transcript file, oldest first: [{ leg, file }]. */
function legFiles(profileId, sessionId) {
  // With no desktop store, legOf is empty and the chat is just this session.
  const { legOf } = chats.readChats();
  const out = [];
  for (const leg of chats.chainLegs(sessionId, legOf)) {
    const file = transcriptPath(profileId, leg);
    if (file) out.push({ leg, file });
  }
  return out;
}

/**
 * Entry points of headless runs that are not chats: `claude -p` and the
 * Python SDK. `sdk-ts` is missing on purpose: it is what this app's own chats
 * record, since they run through the TypeScript Agent SDK.
 */
const HEADLESS_ENTRYPOINTS = new Set(['sdk-cli', 'sdk-py']);

/**
 * Whether a transcript, from its first and last bytes, is a headless run
 * rather than a chat: the same test as the SDK's `includeProgrammatic: false`
 * (a headless entry point, a session another session's tool started, a
 * daemon), except that the TypeScript SDK's sessions count as chats.
 *
 * The SDK's own test hid every chat started in this app: they all record
 * `"entrypoint":"sdk-ts"`. Only chats first opened in Claude Desktop or the
 * terminal were listed.
 */
function isHeadlessRun(head, tail = '') {
  const entrypoint = (text) => /"entrypoint":\s*"([^"]*)"/.exec(text)?.[1];
  const point = entrypoint(head) ?? entrypoint(tail);
  if (point && HEADLESS_ENTRYPOINTS.has(point)) return true;
  const firstEntry = head.split('\n').find((line) => line.includes('"parentUuid":')) || '';
  if (/"nestedSession":\s*true/.test(firstEntry)) return true;
  return /"sessionKind":\s*"daemon(-worker)?"/.test(firstEntry);
}

const PEEK_BYTES = 64 * 1024;

/** The first and last bytes of a file, as text; empty strings when it cannot be read. */
async function peek(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    const read = async (position, length) => {
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - position)));
      const { bytesRead } = await handle.read(buf, 0, buf.length, position);
      return buf.toString('utf8', 0, bytesRead);
    };
    const head = await read(0, PEEK_BYTES);
    const tail = size > PEEK_BYTES ? await read(Math.max(PEEK_BYTES, size - PEEK_BYTES), PEEK_BYTES) : '';
    return { head, tail };
  } catch {
    return { head: '', tail: '' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Whether a session's transcript is a headless run (see `isHeadlessRun`). No file: not one. */
async function isHeadlessSession(profileId, sessionId) {
  const file = transcriptPath(profileId, sessionId);
  if (!file) return false;
  const { head, tail } = await peek(file);
  return isHeadlessRun(head, tail);
}

/** The `system` entries replay shows: what a local command printed, and a compaction. */
const REPLAYED_SYSTEM = new Set(['local_command', 'compact_boundary']);

/** A main-thread conversation entry: not a sidechain, a subagent frame or bookkeeping. */
const isConversationEntry = (entry) =>
  !entry.isSidechain
  && (entry.type === 'user' || entry.type === 'assistant' || (entry.type === 'system' && REPLAYED_SYSTEM.has(entry.subtype)))
  // Subagent frames are their own lane, under either spelling.
  && !entry.parentToolUseId && !entry.parent_tool_use_id;

/**
 * The last `limit` conversation entries straight from the transcript file
 * (all of them when `limit` is 0).
 *
 * The SDK builds its reply by following `parentUuid` links, which a compaction
 * inside a single file breaks: the file then holds two disjoint branches and
 * the walk returns only the newest one. On this machine that turned a chat of
 * 1532 messages into 4 — the compaction boilerplate and nothing else. Reading
 * the file in order gets the conversation as it was written.
 */
async function readTranscriptFile(file, { limit = 400 } = {}) {
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // A half-written line costs that line, not the transcript.
    }
    if (isConversationEntry(entry)) entries.push(entry);
  }
  return limit && entries.length > limit ? entries.slice(-limit) : entries;
}

/** Only the newest entries are kept: a ceiling against a pathological history, not a view setting. */
const MAX_ENTRIES = 6000;

/**
 * The whole conversation behind one sidebar row, as stored entries, or an
 * empty array when no leg has a file.
 *
 * Reading just the live file showed a fraction of the conversation — the
 * liveops chat here has four legs holding 2058 distinct messages, of which 398
 * were rendered. So every leg is read, oldest first, and merged:
 *  - duplicates are dropped by `uuid`, because each leg replays part of the
 *    one before it (921 of 1494 entries overlapped in one pair here);
 *  - the result is ordered by timestamp, since a compaction leaves two
 *    disjoint `parentUuid` branches in one file and file order alone cannot be
 *    trusted across legs.
 */
async function readChatEntries(profileId, sessionId) {
  const merged = [];
  const seen = new Set();
  for (const { file } of legFiles(profileId, sessionId)) {
    for (const entry of await readTranscriptFile(file, { limit: 0 })) {
      if (entry.uuid) {
        if (seen.has(entry.uuid)) continue;
        seen.add(entry.uuid);
      }
      merged.push(entry);
    }
  }
  // A stable sort keeps each leg's own order among entries sharing a stamp.
  merged.sort((a, b) => Date.parse(a.timestamp || 0) - Date.parse(b.timestamp || 0));
  return merged.length > MAX_ENTRIES ? merged.slice(-MAX_ENTRIES) : merged;
}

module.exports = {
  transcriptPath,
  legFiles,
  isConversationEntry,
  isHeadlessRun,
  isHeadlessSession,
  readTranscriptFile,
  readChatEntries,
  MAX_ENTRIES,
};
