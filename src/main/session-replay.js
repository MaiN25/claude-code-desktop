'use strict';
/**
 * Stored transcript entries as replayed turns.
 *
 * A transcript holds what the CLI wrote, not what the live stream emitted, and
 * the user side in particular is wrapped in tags (pastes, other sessions'
 * messages, `!` commands, compaction summaries). `normalize` turns stored
 * messages into the same turn shape the live chat shows, using the block
 * readers in messages.js, so a replayed chat looks like the live one. Pure:
 * no files, no SDK.
 */

const { blocksOf } = require('./transcript-io');
const { imageParts, limitImageData } = require('./user-images');
const { assistantBlockEvents, userBlockEvents, hasTaskNotification, peerMessageOf, failureNotice, storedSystemEvents } = require('./messages');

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
 * A pasted image reaches the transcript as the CLI's own marker carrying an
 * absolute path into a temp directory — "[Image: source:
 * /private/tmp/claude-504/-Users-…/images/6.webp]". In a bubble that is a
 * wall of path, so only the file name is kept.
 */
const IMAGE_MARKER = /\[Image:\s*source:\s*([^\]]+)\]/g;

const shortenImagePaths = (text) =>
  text.replace(IMAGE_MARKER, (_, path) => `[Image: ${path.trim().split(/[\\/]/).filter(Boolean).pop() || 'attached'}]`);

/**
 * Split a stored user message into labelled parts.
 *
 * Each part is `{ kind, text }`, where kind is one of `text` (the user's own
 * words), `paste`, `peer`, `bash`, `output`, `command` or `compact`. Plumbing
 * is dropped. A message with nothing left returns an empty array, which keeps
 * tool-result-only envelopes out of the transcript.
 */
function userParts(blocks, { images = true } = {}) {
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
  // Pictures first, as the thumbnails above the words; image-only messages still show.
  if (images) parts.unshift(...imageParts(blocks));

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


/** A user entry as turns: another session's message, tool results, or the user's own bubble. */
function userTurns(entry, at) {
  const content = entry.message?.content;
  // Another session's message: its words in a card, as live, not the CLI's
  // lead-in line as yours. `text` stays empty: none of it is yours.
  const peer = peerMessageOf(entry);
  if (peer) {
    return [{ role: 'user', text: '', parts: [{ kind: 'peer', text: peer.text, name: peer.name }], ...at, parentUuid: entry.parentUuid || null }];
  }
  const out = userBlockEvents(content).map(turnOf);
  if (hasTaskNotification(content)) return out;
  // Tool-result-only envelopes, reminders and CLI plumbing leave no parts.
  // `text` stays the user's own words so anything reading a turn's text —
  // search, titles — is unaffected by the split.
  // Pictures belong to a message you sent: not to Claude Code's own meta text,
  // and not to a tool-result envelope.
  const blocks = blocksOf(content);
  const parts = userParts(blocks, { images: !entry.isMeta && !blocks.some((b) => b?.type === 'tool_result') });
  if (!parts.length) return out;
  const ownWords = parts.filter((p) => p.kind === 'text').map((p) => p.text).join('\n');
  // Text Claude Code adds on its own (a skill's instructions after the Skill
  // tool, for one) is stored as a user message marked isMeta. It is not
  // something you wrote, so it is shown as a note, not your bubble.
  if (entry.isMeta) {
    if (ownWords.trim()) out.push({ role: 'meta', text: ownWords });
  }
  // uuid, parentUuid and leg: where this message sits, for fork, rewind and edit.
  else out.push({ role: 'user', text: ownWords, parts, ...at, parentUuid: entry.parentUuid || null });
  return out;
}

/** An assistant entry as turns: its blocks, then the failure notice if the API call failed. */
function assistantTurns(entry, at) {
  const out = [];
  for (const event of assistantBlockEvents(entry.message?.content, { uuid: at.uuid })) {
    // Live shows an empty text block as nothing; a stored one would be an empty bubble.
    if (event.kind === 'assistant-text') {
      if (event.text.trim()) out.push({ ...turnOf(event), leg: at.leg });
    } else {
      out.push(turnOf(event));
    }
  }
  // The stored text of a failed call is Claude Code's own wording; live also
  // said what it means and what to do.
  const failure = failureNotice(entry.error);
  if (failure) out.push(turnOf(failure));
  return out;
}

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
    const at = { uuid: entry.uuid || null, leg: entry.sessionId || null };
    if (entry.type === 'user') out.push(...userTurns(entry, at));
    else if (entry.type === 'assistant') out.push(...assistantTurns(entry, at));
    // Command output and finished compactions, as the live stream showed them.
    else if (entry.type === 'system') out.push(...storedSystemEvents(entry).map(turnOf));
  }
  return limitImageData(out);
}

module.exports = { normalize };
