'use strict';
/**
 * Sub-chats: Claude proposes moving a separate deliverable into a chat of its
 * own, nested under this one. A subagent works out of sight and its report
 * stays in this chat's context; a sub-chat can be watched, answered and
 * steered, and keeps this chat small.
 *
 * Claude calls the propose tool; the call waits until the person picks Start
 * or Keep here on the card, and its result tells Claude which.
 */

const { randomUUID } = require('node:crypto');

const SERVER = 'sub-chats';
const TOOL = 'propose_sub_chat';
const TOOL_ID = `mcp__${SERVER}__${TOOL}`;

const MAX_TITLE = 80;
const MAX_BRIEF = 8000;

const DESCRIPTION = 'Propose moving a separate piece of work into its own chat, nested under this one. '
  + 'The user sees a card with your title and brief and picks Start or Keep here; this call returns their choice. '
  + 'Use it for a deliverable of its own that the user will want to follow and steer (its own branch or PR, '
  + 'a document, a long investigation), not for quick lookups whose answer you need next (use a subagent or do '
  + 'them yourself) and not for the main thing the user asked of this chat. The new chat starts without this '
  + 'chat\'s history: the brief must stand alone, with the goal, the files or area, what is already decided, '
  + 'and what done looks like.';

/** Added to the system prompt, next to the subagent policy. */
const GUIDANCE = ' Sub-chats: when the request includes separate work that ends in a deliverable of its own, '
  + `propose it with ${TOOL_ID} rather than starting a subagent or doing it here, then carry on with the rest. `
  + 'Subagents are for lookups whose results you need for your next step in this chat.';

const INPUT_SHAPE = (z) => ({
  title: z.string().describe('Short name for the new chat, under 60 characters.'),
  brief: z.string().describe('The first message of the new chat: a self-contained brief.'),
});

/** What the tool returns to Claude for each outcome. */
function resultText(choice, title) {
  switch (choice) {
    case 'start':
      return `The user started "${title}" as its own chat, which is now working on the brief. Do not do that work `
        + 'in this chat. Carry on with anything else that is left here, or end your turn with one line saying '
        + 'the work moved to the sub-chat.';
    case 'here':
      return 'The user chose to keep this work in this chat. Do it here now.';
    default:
      return 'The proposal was dismissed without a choice. Do not start that work; ask the user how to proceed.';
  }
}

const clean = (value, max) => String(value ?? '').trim().slice(0, max);

/** Proposals waiting for the person, keyed by request id. */
class Proposals {
  constructor(emit) {
    this.emit = emit;
    this.pending = new Map();
  }

  /** Show the card and wait. `signal` aborts when Claude Code cancels the call. */
  propose({ title, brief } = {}, signal) {
    const t = clean(title, MAX_TITLE) || 'Sub-chat';
    const b = clean(brief, MAX_BRIEF);
    if (!b) return Promise.resolve({ isError: true, text: 'A sub-chat needs a brief: the first message of the new chat.' });
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const settle = (choice, finalTitle = t) => {
        if (!this.pending.has(requestId)) return false;
        this.pending.delete(requestId);
        if (choice !== 'start' && choice !== 'here') this.emit({ kind: 'sub-chat-settled', requestId });
        resolve({ isError: false, text: resultText(choice, finalTitle) });
        return true;
      };
      this.pending.set(requestId, settle);
      signal?.addEventListener('abort', () => settle('dismissed'));
      this.emit({ kind: 'sub-chat-proposal', requestId, title: t, brief: b });
    });
  }

  /** The person's choice: 'start' or 'here'. False when nothing is waiting under that id. */
  respond(requestId, choice, title) {
    const settle = this.pending.get(requestId);
    if (!settle) return false;
    return settle(choice === 'start' ? 'start' : 'here', clean(title, MAX_TITLE) || undefined);
  }

  /** On interrupt or close: nothing waits forever. */
  dismissAll() {
    for (const settle of [...this.pending.values()]) settle('dismissed');
  }
}

/** The in-process MCP server Claude Code loads, built from the SDK's helpers. */
function buildServer({ createSdkMcpServer, tool }, z, proposals) {
  const propose = tool(TOOL, DESCRIPTION, INPUT_SHAPE(z), async (args, extra) => {
    const { isError, text } = await proposals.propose(args, extra?.signal);
    return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
  });
  return createSdkMcpServer({ name: SERVER, version: '1.0.0', tools: [propose] });
}

module.exports = { SERVER, TOOL, TOOL_ID, GUIDANCE, DESCRIPTION, Proposals, resultText, buildServer, MAX_BRIEF };
