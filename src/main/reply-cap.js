'use strict';
/**
 * Caps an MCP tool reply by the room left in context.
 *
 * One oversized reply (a list call returning 80k tokens) forces a compaction,
 * the model re-calls the tool, and the cycle repeats. Cutting the reply to a
 * share of what is left — and saying so, with a nudge to filter instead of
 * re-calling — is cheaper than any of that.
 *
 * Budget: half the room left under the compaction threshold, never more than
 * 25% of the window or MAX_TOKENS, and never less than 2,000 tokens. The fixed
 * ceiling matters on large windows: 25% of 1M would let one reply take 250k. Text is counted at two
 * characters per token, which over-counts on purpose: a cap that errs small is
 * safe, one that errs large is the problem it exists to solve.
 */

const DEFAULT_WINDOW = 200_000;
const THRESHOLD = 0.8;
const MAX_SHARE = 0.25;
const MIN_TOKENS = 2_000;
const MAX_TOKENS = 15_000;
const CHARS_PER_TOKEN = 2;

/** Token budget for one reply, given the window and the tokens already used. */
function replyBudget({ window = DEFAULT_WINDOW, used = 0 } = {}) {
  const room = Math.max(0, window * THRESHOLD - used);
  return Math.round(Math.min(window * MAX_SHARE, MAX_TOKENS, Math.max(MIN_TOKENS, room / 2)));
}

const { compressText, tidyText, searchableCopy, NOTE_ROOM } = require('./compress');

/** Replies smaller than this are left exactly as they are. */
const TIDY_FROM = 8_000;
/** A lossless tidy is used only when it saves at least this share. */
const TIDY_MIN_SAVING = 0.15;

const fmt = (n) => n.toLocaleString('en-US');

function noteFor({ kind, lossy, shown, total, savedAt, records }) {
  if (!lossy) {
    return `\n\n[Reformatted to save context (${fmt(total)} → ${fmt(shown)} characters): whitespace removed, repeated `
      + 'lines counted, uniform lists of objects shown as {columns, rows}. Nothing was dropped.]';
  }
  const what = `[Compressed ${kind === 'text' ? '' : `${kind} `}reply: ${fmt(shown)} of ${fmt(total)} characters kept. `;
  const layout = records ? ' with one record per line, so a Grep for an id or name returns the whole record' : '';
  return savedAt
    ? `\n\n${what}The full reply is saved at ${savedAt}${layout}. For anything left out, use the Grep tool on that file `
      + '(-C for surrounding lines) or the Read tool with offset and limit, not a shell command and not a repeat of the call: '
      + 'both tools work there without asking.]'
    : `\n\n${what}Do not repeat this call as is: narrow it with a filter, a smaller limit or a page.]`;
}

/**
 * Shrink one reply's text, or return null to leave it alone. Over the limit
 * it is compressed by kind and the full text saved via `save`; under it, a
 * big reply is only tidied, and only when that pays.
 */
function shrink(text, limit, save) {
  if (text.length <= TIDY_FROM) return null;
  if (text.length <= limit) {
    const t = tidyText(text);
    if (t.text.length > text.length * (1 - TIDY_MIN_SAVING)) return null;
    return { text: t.text + noteFor({ kind: t.kind, lossy: false, shown: t.text.length, total: text.length }), lossy: false };
  }
  const r = compressText(text, Math.max(1_000, limit - NOTE_ROOM));
  const copy = r.lossy && save ? searchableCopy(text) : null;
  const savedAt = copy ? save(copy.text) : null;
  const note = noteFor({ ...r, shown: r.text.length, total: text.length, savedAt, records: Boolean(savedAt && copy.records) });
  return { text: r.text + note, lossy: r.lossy, kind: r.kind };
}

/** The text blocks of a tool response, in whatever shape the SDK passed it. */
function textBlocks(response) {
  if (typeof response === 'string') return null;
  if (Array.isArray(response)) return response;
  if (response && Array.isArray(response.content)) return response.content;
  return null;
}

/**
 * Returns a replacement response when `response` is big, else null. The shape
 * (string, block array, or `{ content: [...] }`) is kept; several text blocks
 * are joined into one, in the place of the first, around any other blocks.
 * @param {(fullText:string)=>string|null} [save]  stores the full reply, returns its path
 */
function capReply(response, budgetTokens, save) {
  const limit = budgetTokens * CHARS_PER_TOKEN;

  if (typeof response === 'string') return shrink(response, limit, save)?.text ?? null;

  const blocks = textBlocks(response);
  if (!blocks) return null;
  const texts = blocks.filter((b) => b?.type === 'text');
  if (!texts.length) return null;
  const joined = texts.map((b) => String(b.text || '')).join('\n');
  const out = shrink(joined, limit, save);
  if (!out) return null;

  const kept = [];
  let placed = false;
  for (const block of blocks) {
    if (block?.type !== 'text') kept.push(block);
    else if (!placed) {
      kept.push({ ...block, text: out.text });
      placed = true;
    }
  }
  return Array.isArray(response) ? kept : { ...response, content: kept };
}

module.exports = { replyBudget, capReply, DEFAULT_WINDOW, THRESHOLD, TIDY_FROM };
