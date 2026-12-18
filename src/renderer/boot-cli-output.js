'use strict';
/* Two kinds of transcript notice that update in place: keyed notices (an API retry, attempt by attempt) and the "Claude Code output" card for stderr. Definitions only; boot.js's event handlers call them. */

/* --------------------------- updatable notices --------------------------- */

/**
 * Notices sent with a `key` (an API retry, attempt by attempt) replace their
 * own text instead of stacking. Forgotten at the end of each turn.
 */
const keyedNotices = new Map();

function upsertNotice(key, text, level = 'info') {
  const held = keyedNotices.get(key);
  if (held && held.isConnected) {
    held.className = `notice ${level}`;
    held.textContent = text;
    return;
  }
  sealStream(MAIN_LANE);
  const notice = node('div', `notice ${level}`);
  notice.textContent = text;
  appendTurn(MAIN_LANE, notice);
  keyedNotices.set(key, notice);
  autoScroll();
}

/* --------------------------- Claude Code output --------------------------- */

/**
 * What the CLI printed to stderr. Most of it is noise, so it stays in the
 * console unless a line looks like a real error or the chat fails; then it
 * shows as one collapsed "Claude Code output" card, which later lines extend.
 */
const CLI_ERROR_LINE = /error|fatal|failed/i;
const CLI_OUTPUT_MAX_LINES = 200;
const cliOutput = { conversationId: null, lines: [], card: null, pre: null, failed: false };

function resetCliOutput() {
  Object.assign(cliOutput, { conversationId: state.conversationId, lines: [], card: null, pre: null, failed: false });
}

function noteCliOutput(text) {
  if (cliOutput.conversationId !== state.conversationId) resetCliOutput();
  const lines = String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean);
  if (!lines.length) return;
  cliOutput.lines.push(...lines);
  if (cliOutput.lines.length > CLI_OUTPUT_MAX_LINES) cliOutput.lines.splice(0, cliOutput.lines.length - CLI_OUTPUT_MAX_LINES);
  if (cliOutput.failed || cliOutput.card?.root.isConnected || lines.some((line) => CLI_ERROR_LINE.test(line))) showCliOutput();
}

function showCliOutput({ failed = false } = {}) {
  if (cliOutput.conversationId !== state.conversationId) resetCliOutput();
  // Lines that arrive after a failure (the process flushing as it exits) show too.
  if (failed) cliOutput.failed = true;
  if (!cliOutput.lines.length) return;
  const text = cliOutput.lines.join('\n');
  if (cliOutput.card?.root.isConnected) {
    cliOutput.pre.textContent = text;
    cliOutput.card.sub.textContent = lineCount(text);
    return;
  }
  sealStream(MAIN_LANE);
  cliOutput.card = makeCard('Claude Code output', lineCount(text), { collapsed: true });
  cliOutput.pre = node('pre', 'quoted');
  cliOutput.pre.textContent = text;
  cliOutput.card.body.appendChild(cliOutput.pre);
  appendTurn(MAIN_LANE, cliOutput.card.root);
  autoScroll();
}
