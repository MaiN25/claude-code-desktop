'use strict';
/**
 * The cards a chat waits on: permission requests (the SDK's canUseTool) and
 * MCP elicitations (its onElicitation).
 *
 * Each card is a promise the SDK awaits, kept in a map by request id until
 * the person answers it in the renderer, the chat stops, or the SDK withdraws
 * it. A Conversation owns one ChatCards and delegates to it, so runner.js
 * keeps only the query's lifecycle.
 */

const { randomUUID } = require('node:crypto');
const subChats = require('./sub-chats');
const { elicitationOf, elicitationContentOf, planTextOf } = require('./sdk-shapes');

/** Tools acceptEdits allows without asking. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * A card waiting in `pending` (a Map by request id) for the person's answer.
 * `settle(result)` answers it once and forgets it; it returns false when the
 * card was already answered.
 */
function waitForCard(pending, fields) {
  const requestId = randomUUID();
  let resolve;
  const answer = new Promise((r) => (resolve = r));
  const settle = (result) => {
    if (!pending.delete(requestId)) return false;
    resolve(result);
    return true;
  };
  pending.set(requestId, { ...fields, settle });
  return { requestId, settle, answer };
}

class ChatCards {
  /** @param {(event:object)=>void} emit  the chat's event sink */
  constructor(emit) {
    this.emit = emit;
    this.permissions = new Map();
    this.elicitations = new Map();
  }

  /** Ask the renderer for a decision; resolved later by respondToPermission(). */
  askPermission(toolName, input, { signal, suggestions } = {}) {
    // The sub-chat card is itself the question, so the call needs no permission card.
    if (toolName === subChats.TOOL_ID) return Promise.resolve({ behavior: 'allow' });
    if (signal?.aborted) return Promise.resolve({ behavior: 'deny', message: 'Cancelled before a decision was made.' });
    const { requestId, settle, answer } = waitForCard(this.permissions, { suggestions, toolName });
    signal?.addEventListener('abort', () => settle({ behavior: 'deny', message: 'Cancelled before a decision was made.' }));
    this.emit({
      kind: 'permission-request',
      requestId,
      toolName,
      input,
      suggestions,
      ...(toolName === 'ExitPlanMode' ? { planText: planTextOf(input) } : {}),
    });
    return answer;
  }

  /**
   * @param {'allow'|'allow-always'|'deny'} decision
   * @param {string} [message]  why, for a deny; the model reads it
   * @param {object} [updatedInput]  replacement input, e.g. AskUserQuestion's answers
   */
  respondToPermission(requestId, decision, message, updatedInput) {
    const pending = this.permissions.get(requestId);
    if (!pending) return false;
    if (decision === 'deny') {
      pending.settle({ behavior: 'deny', message: message || 'Denied by the user.' });
      return true;
    }
    // Claude Code often sends no suggestion for connector tools; applying an
    // empty list saved nothing, so the same tool asked again. Then the rule
    // is this tool, for this chat.
    const rules = pending.suggestions?.length
      ? pending.suggestions
      : [{ type: 'addRules', rules: [{ toolName: pending.toolName }], behavior: 'allow', destination: 'session' }];
    pending.settle({
      behavior: 'allow',
      ...(decision === 'allow-always' ? { updatedPermissions: rules } : {}),
      ...(updatedInput ? { updatedInput } : {}),
    });
    return true;
  }

  /**
   * A mode change applies to the calls that follow, but a card already
   * waiting kept waiting, so the switch looked like it did nothing. Settle the
   * waiting ones the new mode covers. Questions and plan approvals are yours
   * to answer, never a permission the mode can grant.
   */
  settleCoveredBy(mode) {
    const covered = (tool) => {
      if (tool === 'AskUserQuestion' || tool === 'ExitPlanMode') return false;
      return mode === 'bypassPermissions' || (mode === 'acceptEdits' && EDIT_TOOLS.has(tool));
    };
    for (const [requestId, pending] of [...this.permissions]) {
      if (!covered(pending.toolName)) continue;
      pending.settle({ behavior: 'allow' });
      this.emit({ kind: 'permission-settled', requestId, text: 'Allowed by the new permission mode.' });
    }
  }

  /**
   * An MCP server asks for input: a sign-in page to open (url) or a few
   * fields (form). The card answers through respondToElicitation(); a stop,
   * a close or the CLI withdrawing it cancels.
   */
  askElicitation(request, { signal } = {}) {
    if (signal?.aborted) return Promise.resolve({ action: 'cancel' });
    const shown = elicitationOf(request);
    const { requestId, settle, answer } = waitForCard(this.elicitations, { mode: shown.mode, fields: shown.fields });
    signal?.addEventListener('abort', () => {
      if (settle({ action: 'cancel' })) this.emit({ kind: 'mcp-elicitation-settled', requestId, text: 'No longer waiting: the connector withdrew it.' });
    });
    this.emit({ kind: 'mcp-elicitation', requestId, ...shown });
    return answer;
  }

  /**
   * The person's answer on an elicitation card. A form's content is checked
   * against the fields it asked for. Returns { ok, error }.
   * @param {{action:'accept'|'decline'|'cancel', content?:object}} answer
   */
  respondToElicitation(requestId, { action, content } = {}) {
    const pending = this.elicitations.get(requestId);
    if (!pending) return { ok: false, error: 'That request is no longer waiting for an answer.' };
    if (action !== 'accept') {
      pending.settle({ action: action === 'decline' ? 'decline' : 'cancel' });
      return { ok: true };
    }
    if (pending.mode === 'url') {
      pending.settle({ action: 'accept' });
      return { ok: true };
    }
    const checked = elicitationContentOf(pending.fields, content);
    if (checked.error) return { ok: false, error: checked.error };
    pending.settle({ action: 'accept', content: checked.content });
    return { ok: true };
  }

  /** Answer every waiting card: permission requests are denied with `message`, elicitations cancelled. */
  denyAll(message) {
    for (const [, pending] of this.permissions) pending.settle({ behavior: 'deny', message });
    this.permissions.clear();
    for (const [requestId, pending] of [...this.elicitations]) {
      pending.settle({ action: 'cancel' });
      this.emit({ kind: 'mcp-elicitation-settled', requestId, text: 'Cancelled.' });
    }
  }
}

module.exports = { ChatCards };
