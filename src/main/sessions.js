'use strict';
/**
 * Session browsing across both profiles.
 *
 * The SDK's session functions read the config directory named by
 * CLAUDE_CONFIG_DIR, so each call is wrapped in a serialized env swap. The
 * queue matters: two concurrent listings would otherwise race on one env var
 * and read the wrong profile's history.
 */

const fs = require('node:fs');

const profiles = require('./profiles');
const chats = require('./chats');
const { loadSdk, serial } = require('./sdk');
const { blocksOf, eachEntry, transcriptFile } = require('./transcript-io');
const { assistantBlockEvents, userBlockEvents, hasTaskNotification, peerMessageOf, failureNotice, storedSystemEvents } = require('./messages');

const oneAtATime = serial();

/** Run `fn` with CLAUDE_CONFIG_DIR pointed at one profile, one call at a time. */
function withProfile(profileId, fn) {
  const dir = profiles.configDirFor(profileId);
  if (!dir) return Promise.reject(new Error(`Unknown provider "${profileId}".`));
  return withConfigDir(dir, fn);
}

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

/** Sessions for one profile, newest first, tagged with the profile they came from. */
async function listForProfile(profileId, { limit = 80, dir } = {}) {
  const sessions = await withProfile(profileId, ({ listSessions }) =>
    listSessions({ limit, dir, includeProgrammatic: false }),
  );
  return sessions
    .filter((s) => !s.archived)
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
    }));
}

/**
 * Merged, newest-first list across every requested profile, one row per
 * conversation rather than per transcript.
 *
 * A compaction or resume starts a fresh CLI session id, so the SDK reports each
 * leg of a long chat as its own session; collapsing them is what keeps one chat
 * from filling the sidebar with copies of itself.
 */
async function listAll({ profiles: ids = null, limit = 80, dir } = {}) {
  // Providers sharing one config folder share one history: list it once.
  const wanted = profiles.uniqueByConfigDir(ids || profiles.listProfiles().map((p) => p.id));
  const results = await Promise.all(
    wanted.map((p) =>
      listForProfile(p, { limit, dir }).catch((err) => {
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

// The user side of a transcript is not just what the user typed. The CLI wraps
// several other things in tags there: pasted text, a message from another
// session, a `!` command and its output, a slash command, the summary a
// compaction leaves behind, and its own plumbing. Replayed as one flat bubble
// they are unreadable — one compaction summary here renders 7727px tall — so a
// message is split into parts the renderer can collapse individually.
// The closing tag can carry attributes of its own: a paste really is written
// `<pasted_content id="aed1">…</pasted_content id="aed1">`. Of 114 pastes in
// this history, not one closes with a bare `</pasted_content>`, so a strict
// close matches nothing and the whole block leaks into the bubble as raw text.
//
// The family is named, never matched by shape: counting tags over the 11,564
// user text blocks in this history turns up <div> 103, <span> 195, <td> 70,
// <MudText> 15 and more — markup people pasted or asked about, which a
// catch-all would swallow along with the machinery.
const ENVELOPE = new RegExp(
  '<(pasted_content|cross-session-message|agent-message|bash-input|bash-stdout'
    + '|bash-stderr|command-name|command-message|command-args|local-command-stdout'
    + '|local-command-stderr|local-command-caveat|task-notification'
    + '|side-sessions-event|tools-used-before-summary|fork-boilerplate'
    + '|recent-project-folders|scheduled-task|system-reminder)\\b[^>]*>([\\s\\S]*?)<\\/\\1\\b[^>]*>',
  'g',
);

// Inside a message from another agent the harness nests its own fields. The
// ids and token counts are bookkeeping; the words are what the agent said.
const FIELD_NOISE = new RegExp(
  '<(task-id|tool-use-id|usage|subagent_tokens|tool_uses|duration_ms|task-type)'
    + '\\b[^>]*>[\\s\\S]*?<\\/\\1\\b[^>]*>\\s*',
  'g',
);
const FIELD_TAGS = /<\/?(summary|note|result|status|output-file|event)\b[^>]*>/g;

const unwrapFields = (text) => text.replace(FIELD_NOISE, '').replace(FIELD_TAGS, '').trim();

// Nothing the user said and nothing worth a bubble.
const PLUMBING = new Set([
  'system-reminder',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'task-notification',
  'command-message',
  'side-sessions-event',
  'tools-used-before-summary',
  'fork-boilerplate',
  'recent-project-folders',
  'scheduled-task',
]);

const COMPACT_SUMMARY = /^This session is being continued/;

/**
 * Split a stored user message into labelled parts.
 *
 * Each part is `{ kind, text }`, where kind is one of `text` (the user's own
 * words), `paste`, `peer`, `bash`, `output`, `command` or `compact`. Plumbing
 * is dropped. A message with nothing left returns an empty array, which keeps
 * tool-result-only envelopes out of the transcript.
 */
/**
 * A pasted image reaches the transcript as the CLI's own marker carrying an
 * absolute path into a temp directory — "[Image: source:
 * /private/tmp/claude-504/-Users-…/images/6.webp]". In a bubble that is a
 * wall of path, so only the file name is kept.
 */
const IMAGE_MARKER = /\[Image:\s*source:\s*([^\]]+)\]/g;

const shortenImagePaths = (text) =>
  text.replace(IMAGE_MARKER, (_, path) => `[Image: ${path.trim().split(/[\\/]/).filter(Boolean).pop() || 'attached'}]`);

function userParts(blocks) {
  const raw = shortenImagePaths(blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n'));

  const parts = [];
  const push = (kind, text) => {
    const body = text.trim();
    if (!body) return;
    // `!` output belongs to the command above it rather than to a bubble.
    const last = parts[parts.length - 1];
    if (kind === 'output' && last && (last.kind === 'bash' || last.kind === 'output')) {
      last.output = [last.output, body].filter(Boolean).join('\n');
      return;
    }
    parts.push(kind === 'bash' ? { kind, text: body, output: '' } : { kind, text: body });
  };

  let at = 0;
  let command = null;
  for (const m of raw.matchAll(ENVELOPE)) {
    push('text', raw.slice(at, m.index));
    at = m.index + m[0].length;
    const [, tag, inner] = m;
    if (PLUMBING.has(tag)) continue;
    if (tag === 'pasted_content') push('paste', inner);
    else if (tag === 'cross-session-message') push('peer', inner);
    else if (tag === 'agent-message') push('peer', unwrapFields(inner));
    else if (tag === 'bash-input') push('bash', inner);
    else if (tag === 'bash-stdout' || tag === 'bash-stderr') push('output', inner);
    else if (tag === 'command-name') { command = inner.trim(); push('command', inner); }
    else if (tag === 'command-args' && command) {
      // `/loop 5m …` is stored as the name and the args separately.
      const target = parts.find((p) => p.kind === 'command' && p.text === command);
      if (target && inner.trim()) target.text = `${command} ${inner.trim()}`;
    }
  }
  push('text', raw.slice(at));

  for (const part of parts) {
    if (part.kind === 'text' && COMPACT_SUMMARY.test(part.text)) part.kind = 'compact';
  }
  return parts;
}

/** The replay role of each live event kind that a stored message can hold. */
const ROLE_OF = {
  'assistant-text': 'assistant',
  'assistant-thinking': 'thinking',
  'tool-use': 'tool-use',
  'tool-result': 'tool-result',
  'task-result': 'task-result',
  // Drawn by the live renderers: the command-output card, addNotice, and
  // the finished compaction card.
  'command-output': 'command-output',
  notice: 'notice',
  compact: 'compact',
};

/** A live event as a replayed turn: its kind becomes a role, and the lane goes (replay has its own). */
const turnOf = ({ kind, lane, ...rest }) => ({ role: ROLE_OF[kind], ...rest });

/**
 * Turn stored SessionMessages into the same turn shape the live stream emits.
 * Blocks are read by the same helpers the live chat uses (messages.js), so a
 * replayed chat shows what the live one did.
 */
function normalize(messages, { mainThreadOnly = false } = {}) {
  const out = [];
  for (const entry of messages) {
    // The main thread must not absorb subagent frames; a subagent transcript
    // keeps everything it was given.
    if (mainThreadOnly && (entry.parent_tool_use_id || entry.parent_agent_id)) continue;
    const content = entry.message?.content;
    const at = { uuid: entry.uuid || null, leg: entry.sessionId || null };

    if (entry.type === 'user') {
      // Another session's message: its words in a card, as live, not the
      // CLI's lead-in line as yours. `text` stays empty: none of it is yours.
      const peer = peerMessageOf(entry);
      if (peer) {
        out.push({ role: 'user', text: '', parts: [{ kind: 'peer', text: peer.text, name: peer.name }], ...at, parentUuid: entry.parentUuid || null });
        continue;
      }
      for (const event of userBlockEvents(content)) out.push(turnOf(event));
      if (hasTaskNotification(content)) continue;
      const parts = userParts(blocksOf(content));
      // Skip tool-result-only envelopes, reminders, and CLI plumbing. `text`
      // stays the user's own words so anything reading a turn's text — search,
      // titles — is unaffected by the split.
      // Text Claude Code adds on its own (a skill's instructions after the
      // Skill tool, for one) is stored as a user message marked isMeta. It is
      // not something you wrote, so it is shown as a note, not your bubble.
      if (parts.length && entry.isMeta) {
        out.push({ role: 'meta', text: parts.filter((p) => p.kind === 'text').map((p) => p.text).join('\n') });
      } else if (parts.length) {
        out.push({
          role: 'user',
          text: parts.filter((p) => p.kind === 'text').map((p) => p.text).join('\n'),
          parts,
          // Where this message sits, for fork, rewind and edit.
          uuid: at.uuid,
          parentUuid: entry.parentUuid || null,
          leg: at.leg,
        });
      }
    } else if (entry.type === 'assistant') {
      for (const event of assistantBlockEvents(content, { uuid: at.uuid })) {
        // Live shows an empty text block as nothing; a stored one would be an empty bubble.
        if (event.kind === 'assistant-text') {
          if (event.text.trim()) out.push({ ...turnOf(event), leg: at.leg });
        } else {
          out.push(turnOf(event));
        }
      }
      // A failed API call: the stored text is Claude Code's own wording; live
      // also said what it means and what to do.
      const failure = failureNotice(entry.error);
      if (failure) out.push(turnOf(failure));
    } else if (entry.type === 'system') {
      // Command output and finished compactions, as the live stream showed them.
      for (const event of storedSystemEvents(entry)) out.push(turnOf(event));
    }
  }
  return out;
}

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

/** The `system` entries replay shows: what a local command printed, and a compaction. */
const REPLAYED_SYSTEM = new Set(['local_command', 'compact_boundary']);

/** A main-thread conversation entry: not a sidechain, a subagent frame or bookkeeping. */
const isConversationEntry = (entry) =>
  !entry.isSidechain
  && (entry.type === 'user' || entry.type === 'assistant' || (entry.type === 'system' && REPLAYED_SYSTEM.has(entry.subtype)))
  // Subagent frames are their own lane, under either spelling.
  && !entry.parentToolUseId && !entry.parent_tool_use_id;

/**
 * The last `limit` conversation entries straight from the transcript file.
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
  return parseTranscript(text, { limit });
}

function parseTranscript(text, { limit }) {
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

/**
 * The whole conversation behind one sidebar row.
 *
 * A row is a chat, not a transcript: compacting or resuming starts a new CLI
 * session and a new file, and only the live one is listed. Reading just that
 * file showed a fraction of the conversation — the liveops chat here has four
 * legs holding 2058 distinct messages, of which 398 were rendered.
 *
 * So every leg is read, oldest first, and merged:
 *  - duplicates are dropped by `uuid`, because each leg replays part of the
 *    one before it (921 of 1494 entries overlapped in one pair here);
 *  - the result is ordered by timestamp, since a compaction leaves two
 *    disjoint `parentUuid` branches in one file and file order alone cannot be
 *    trusted across legs.
 *
 * `limit` keeps only the newest N and is a ceiling against a pathological
 * history, not a view setting.
 */
async function transcript(profileId, sessionId, { limit = 6000 } = {}) {
  const merged = [];
  const seen = new Set();
  for (const { file } of legFiles(profileId, sessionId)) {
    for (const entry of await readTranscriptFile(file, { limit: 0 })) {
      const id = entry.uuid;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      merged.push(entry);
    }
  }
  // A stable sort keeps each leg's own order among entries sharing a stamp.
  merged.sort((a, b) => Date.parse(a.timestamp || 0) - Date.parse(b.timestamp || 0));

  if (merged.length) {
    const kept = limit && merged.length > limit ? merged.slice(-limit) : merged;
    return normalize(kept, { mainThreadOnly: true });
  }
  // No files for any leg: fall back to the SDK's own reader.
  const viaSdk = await withProfile(profileId, ({ getSessionMessages }) =>
    getSessionMessages(sessionId, { limit: limit || 400 }),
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
async function subagentIndex(profileId, sessionId) {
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
async function subagentTranscript(profileId, sessionId, agentId, { limit = 400 } = {}) {
  const messages = await withProfile(profileId, ({ getSubagentMessages }) =>
    getSubagentMessages(sessionId, agentId, { limit }),
  );
  return normalize(messages);
}

function rename(profileId, sessionId, title) {
  return withProfile(profileId, ({ renameSession }) => renameSession(sessionId, title));
}

function remove(profileId, sessionId) {
  return withProfile(profileId, ({ deleteSession }) => deleteSession(sessionId));
}

/**
 * The opening of a chat as plain "User:"/"Claude:" lines, read from the start
 * of its transcript and stopped early, for S1's title sub-agent.
 */
async function openingExcerpt(profileId, sessionId, { maxChars = 2500 } = {}) {
  const file = transcriptPath(profileId, sessionId);
  if (!file) return '';
  const lines = [];
  let size = 0;
  const read = (entry) => {
    if (entry.isSidechain || (entry.type !== 'user' && entry.type !== 'assistant')) return;
    for (const turn of normalize([entry], { mainThreadOnly: true })) {
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      const text = turn.text.replace(/\s+/g, ' ').trim().slice(0, 700);
      if (!text) continue;
      lines.push(`${turn.role === 'user' ? 'User' : 'Claude'}: ${text}`);
      size += text.length;
    }
  };
  await eachEntry(file, read, { stop: () => size >= maxChars || lines.length >= 6 });
  return lines.join('\n');
}

/**
 * Keyword search over the text of listed chats. No model involved: it reads
 * each transcript once, matching user and assistant words only (tool output
 * would drown every query), and returns a few snippets per chat.
 */
async function searchText(sessions, term, { perChat = 2, signal } = {}) {
  const needle = term.toLowerCase();
  const hits = [];
  for (const session of sessions) {
    if (signal?.aborted) break;
    const file = transcriptPath(session.profileId, session.sessionId);
    if (!file) continue;
    const snippets = [];
    let count = 0;
    await eachEntry(file, (entry) => {
      if (entry.type !== 'user' && entry.type !== 'assistant') return;
      for (const turn of normalize([entry])) {
        if (turn.role !== 'user' && turn.role !== 'assistant') continue;
        const at = turn.text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        count += 1;
        if (snippets.length < perChat) {
          const start = Math.max(0, at - 60);
          snippets.push((start ? '…' : '') + turn.text.slice(start, at + needle.length + 80).replace(/\s+/g, ' ').trim() + '…');
        }
      }
    }, { mustInclude: (raw) => raw.toLowerCase().includes(needle) });
    if (count) hits.push({ profileId: session.profileId, sessionId: session.sessionId, title: session.title, count, snippets });
  }
  return hits.sort((a, b) => b.count - a.count);
}

/**
 * Find a message in a chat's transcripts by its text, for a live chat whose
 * turns arrived without ids. The last match wins: it is the most recent.
 * Returns { uuid, parentUuid, leg } or null.
 */
async function locate(profileId, sessionId, { role, text }) {
  const want = String(text || '').trim();
  if (!want) return null;
  const lastIn = async ({ leg, file }, mustInclude) => {
    let found = null;
    await eachEntry(file, (entry) => {
      if (!isConversationEntry(entry)) return;
      for (const turn of normalize([entry], { mainThreadOnly: true })) {
        if (turn.role === role && turn.text.trim() === want) found = { uuid: turn.uuid, parentUuid: turn.parentUuid || null, leg: turn.leg || leg };
      }
    }, { mustInclude });
    return found;
  };
  // The last match wins, so legs are read newest first and the first leg
  // with a match settles it. The first pass parses only lines holding a
  // piece of the text as it is stored; a full pass is the fallback.
  const legs = legFiles(profileId, sessionId).reverse();
  const piece = storedPiece(want);
  for (const mustInclude of piece ? [piece, null] : [null]) {
    for (const leg of legs) {
      const found = await lastIn(leg, mustInclude);
      if (found) return found;
    }
  }
  return null;
}

/**
 * The longest line of a turn's text, JSON-escaped as the transcript stores
 * it, so a raw line without it cannot hold the turn. Image markers are cut
 * out: the shown text shortens them.
 */
function storedPiece(text) {
  const longest = text.split(/\n|\[Image:[^\]]*\]/).reduce((a, b) => (b.length > a.length ? b : a), '');
  return JSON.stringify(longest).slice(1, -1);
}

/** A new chat holding this one's history up to (and including) `upTo`. */
function fork(profileId, sessionId, { upTo, title } = {}) {
  return withProfile(profileId, ({ forkSession }) => forkSession(sessionId, { ...(upTo ? { upToMessageId: upTo } : {}), ...(title ? { title } : {}) }));
}

module.exports = {
  locate,
  fork,
  openingExcerpt,
  searchText,
  listAll,
  normalize,
  listForProfile,
  transcript,
  subagentIndex,
  subagentTranscript,
  rename,
  legFiles,
  readTranscriptFile,
  remove,
  withConfigDir,
};
