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

const note = (shown, total) =>
  `\n\n[Reply cut to ${shown.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} characters to protect `
  + 'the context window. Do not repeat this call as is: narrow it with a filter, a smaller limit or a page.]';

/** The text blocks of a tool response, in whatever shape the SDK passed it. */
function textBlocks(response) {
  if (typeof response === 'string') return null;
  if (Array.isArray(response)) return response;
  if (response && Array.isArray(response.content)) return response.content;
  return null;
}

/**
 * Returns a replacement response when `response` is over budget, else null.
 * The shape of the input (string, block array, or `{ content: [...] }`) is kept.
 */
function capReply(response, budgetTokens) {
  const limit = budgetTokens * CHARS_PER_TOKEN;

  if (typeof response === 'string') {
    if (response.length <= limit) return null;
    return response.slice(0, limit) + note(limit, response.length);
  }

  const blocks = textBlocks(response);
  if (!blocks) return null;
  const total = blocks.reduce((n, b) => n + (b?.type === 'text' ? String(b.text || '').length : 0), 0);
  if (total <= limit) return null;

  let left = limit;
  const kept = [];
  for (const block of blocks) {
    if (block?.type !== 'text') {
      kept.push(block);
      continue;
    }
    if (left <= 0) continue;
    const text = String(block.text || '');
    kept.push({ ...block, text: text.slice(0, left) });
    left -= text.length;
  }
  const last = [...kept].reverse().find((b) => b?.type === 'text');
  if (last) last.text += note(limit, total);

  return Array.isArray(response) ? kept : { ...response, content: kept };
}

module.exports = { replyBudget, capReply, DEFAULT_WINDOW, THRESHOLD };
