'use strict';
/**
 * Searching and probing transcripts by their text.
 *
 * Three jobs that scan transcript files rather than ask the SDK: the opening
 * of a chat for the title sub-agent, keyword search across chats, and finding
 * one message's uuid for a live chat whose turns arrived without ids. Each
 * stops early or pre-filters raw lines (`eachEntry`'s `mustInclude`), because
 * parsing every line of a large history for every query is what makes search
 * slow.
 */

const { eachEntry } = require('./transcript-io');
const { normalize } = require('./session-replay');
const { transcriptPath, legFiles, isConversationEntry } = require('./session-files');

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

const SNIPPETS_PER_CHAT = 2;

/** A search snippet: the match with some context either side, on one line. */
function snippetAround(text, at, length) {
  const start = Math.max(0, at - 60);
  return (start ? '…' : '') + text.slice(start, at + length + 80).replace(/\s+/g, ' ').trim() + '…';
}

/**
 * Keyword search over the text of listed chats. No model involved: it reads
 * each transcript once, matching user and assistant words only (tool output
 * would drown every query), and returns a few snippets per chat.
 */
async function searchText(sessions, term, { signal } = {}) {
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
        if (snippets.length < SNIPPETS_PER_CHAT) snippets.push(snippetAround(turn.text, at, needle.length));
      }
    }, { mustInclude: (raw) => raw.toLowerCase().includes(needle) });
    if (count) hits.push({ profileId: session.profileId, sessionId: session.sessionId, title: session.title, count, snippets });
  }
  return hits.sort((a, b) => b.count - a.count);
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

module.exports = { openingExcerpt, searchText, locate };
