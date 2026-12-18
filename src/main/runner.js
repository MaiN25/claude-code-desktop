'use strict';
/**
 * Conversation runner: one long-lived Claude Code query per chat.
 *
 * Each Conversation keeps a streaming input queue open, which is what lets a
 * single query serve many turns and makes `canUseTool` available for the
 * in-chat permission cards. How the query is set up lives in chat-options.js,
 * and the readers for what the SDK replies in sdk-shapes.js.
 */

const { randomUUID } = require('node:crypto');
const { resolveProfile } = require('./profiles');
const { DEFAULT_WINDOW } = require('./reply-cap');
const procs = require('./procs');
const { savedCostTotal } = require('./spend-records');
const { subagentModelFor } = require('./subagent-tier');
const subChats = require('./sub-chats');
const { loadSdk } = require('./sdk');
const { translate, usableCommands } = require('./messages');
const { InputQueue, buildContent, compactText } = require('./chat-input');
const { DEFAULT_HOLD_MS, readSettings, defaultModelOf, dialogExpiryMs, applyChatEnv, queryOptions } = require('./chat-options');
const { accountOf, planUsageOf, connectorOf, modelOf, mcpAuthOf, elicitationOf, elicitationContentOf, planTextOf } = require('./sdk-shapes');

/** An error as text. */
const errText = (err) => err?.message || String(err);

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

class Conversation {
  /**
   * @param {object} opts
   * @param {string} opts.profileId  a provider id
   * @param {string} opts.cwd        working directory for the session
   * @param {string} [opts.resume]   session id to resume
   * @param {(event:object)=>void} opts.emit  sink for normalized UI events
   * @param {number|null} [opts.compactAt]   auto-compact window in tokens; unset keeps Claude Code's
   * @param {string} [opts.subagentModel]   'sonnet' | 'haiku' | 'inherit'
   * @param {string[]} [opts.mcpOff]        connectors to switch off before the first turn
   * @param {string[]} [opts.allowTools]    tools from UNUSED_TOOLS this chat turned on, e.g. Artifact
   */
  constructor({ profileId, cwd, resume, permissionMode = 'default', model, effort, compactAt, subagentModel, mcpOff = [], advancedTools, allowTools = [], subagentsWait = true, subagentUse = 'needed', emit }) {
    this.id = randomUUID();
    this.model = model || undefined;
    this.effort = effort || undefined;
    this.profileId = profileId;
    this.cwd = cwd;
    this.resume = resume || undefined;
    this.permissionMode = permissionMode;
    this.compactAt = compactAt || null;
    this.subagentModel = subagentModel || 'inherit';
    this.mcpOff = mcpOff;
    this.advancedTools = Boolean(advancedTools);
    this.subagentsWait = subagentsWait !== false;
    this.subagentUse = subagentUse;
    this.allowTools = allowTools;
    this.emit = emit;

    this.sessionId = resume || null;
    this.queue = new InputQueue();
    this.query = null;
    this.pendingPermissions = new Map();
    this.pendingElicitations = new Map();
    this.proposals = new subChats.Proposals((event) => this.#emit(event));
    this.busy = false;
    this.disposed = false;
    /** Latest context reading, for sizing the MCP reply cap. */
    this.context = { window: DEFAULT_WINDOW, used: 0 };
  }

  #emit(event) {
    if (!this.disposed) this.emit({ conversationId: this.id, ...event });
  }

  /** Resolve the profile, open the query and start pumping messages. */
  async start() {
    const { env, extraArgs, settings, mcpServers, plugins, warnings, profile } = resolveProfile(this.profileId, { cwd: this.cwd });
    for (const text of warnings) this.#emit({ kind: 'notice', level: 'warn', text });
    const userSettings = readSettings(profile.configDir);
    this.chatModel = this.model || defaultModelOf(env, userSettings);
    applyChatEnv(env, {
      compactAt: this.compactAt,
      subagentModel: subagentModelFor(this.profileId, this.chatModel, this.subagentModel),
    });

    const sdk = await loadSdk();
    const { z } = await import('zod');
    // What the chat had already cost: Claude Code's totals continue from it.
    this.costBase = this.resume ? await savedCostTotal(this.profileId, this.resume) : 0;
    const { query } = sdk;
    const provider = {
      env,
      extraArgs,
      settings,
      plugins,
      mcpServers: { ...mcpServers, [subChats.SERVER]: subChats.buildServer(sdk, z, this.proposals) },
    };
    this.query = query({
      prompt: this.queue,
      options: queryOptions(this, provider, {
        emit: (event) => this.#emit(event),
        canUseTool: (toolName, input, opts) => this.#askPermission(toolName, input, opts),
        onElicitation: (request, opts) => this.askElicitation(request, opts),
        // The SDK reads its `stderr` option only for a process it spawns
        // itself, so stderr comes from here.
        onSpawn: (pid) => (this.pid = pid),
        onStderr: (chunk) => {
          const text = chunk.trim();
          if (text) this.#emit({ kind: 'stderr', text });
        },
      }),
    });
    this.#holdPeerMessages(env, settings, userSettings);

    this.#emit({ kind: 'started', profile: profile.id, cwd: this.cwd });
    this.#pump();
    // Connectors go off before the first message is handed over, so its
    // request already has the right tool list (switching later rewrites the
    // cached prompt once), without making the chat wait to open.
    this.switching = this.#switchOff().finally(() => {
      this.switching = null;
    });
    return { conversationId: this.id, profile: profile.id, cwd: this.cwd };
  }

  /**
   * Held peer messages: the CLI's default deadline until it hears a person
   * can answer them; then none, unless a setting or the env sets one.
   * setPeerDelivery tells Claude Code a person here answers them, so held
   * frames carry a preview and a mode-mismatch hold waits for an answer
   * instead of expiring. An internal SDK call, not in its types: absent on
   * older SDKs, where the call throws and the default deadline stays.
   */
  #holdPeerMessages(env, settings, userSettings) {
    const expiry = dialogExpiryMs(env.CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS, settings?.dialogExpiry ?? userSettings.dialogExpiry);
    this.holdExpiryMs = expiry === undefined ? DEFAULT_HOLD_MS : expiry;
    this.#call(async (q) => (await q.setPeerDelivery({ shows_held_messages: true }), true), false).then((on) => {
      if (on && expiry === undefined) this.holdExpiryMs = null;
    });
  }

  /**
   * Answer a held peer message: 'deliver' hands it to Claude, 'deny' drops it.
   * Returns { ok, outcome, error }. outcome is the CLI's: 'delivered',
   * 'denied', 'waiting' (delivered when the queue has room), 'not-decidable'
   * (a setting holds it), 'gone' (already released or dropped), 'refused', 'dropped'.
   */
  async decideHeldPeer(holdId, decision) {
    if (typeof this.query?.decideHeldPeerMessage !== 'function') {
      return { ok: false, error: 'This version of Claude Code cannot answer held messages.' };
    }
    return this.#attempt(async () => {
      const res = await this.query.decideHeldPeerMessage({ hold_id: holdId, decision: decision === 'deliver' ? 'deliver' : 'drop' });
      return { outcome: res?.outcome || null };
    });
  }

  /** Switch this.mcpOff off quietly: a name this provider does not load is not an error. */
  async #switchOff() {
    if (!this.mcpOff.length) return;
    let timer;
    const all = Promise.all(this.mcpOff.map((name) => this.query.toggleMcpServer(name, false).catch(() => {})));
    await Promise.race([all, new Promise((resolve) => (timer = setTimeout(resolve, 8000)))]);
    clearTimeout(timer);
  }

  /** Start a turn with a message from the person, after any start-up connector switches. */
  #pushUser(content, uuid) {
    this.busy = true;
    const message = {
      type: 'user',
      ...(uuid ? { uuid } : {}),
      message: { role: 'user', content },
      parent_tool_use_id: null,
      // Stamps it as keyboard input.
      origin: { kind: 'human' },
    };
    if (this.switching) this.switching.then(() => this.queue.push(message));
    else this.queue.push(message);
    this.#emit({ kind: 'turn-start' });
  }

  /** `fn(query)`, or `fallback` when the chat has no query or the call throws. */
  async #call(fn, fallback) {
    if (!this.query) return fallback;
    try {
      return await fn(this.query);
    } catch {
      return fallback;
    }
  }

  /** `{ ok: true, ...fn() }`, or `{ ok: false, error }` when it throws. */
  async #attempt(fn) {
    try {
      return { ok: true, ...(await fn()) };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
  }

  /**
   * A mode change applies to the calls that follow, but a card already
   * waiting kept waiting, so the switch looked like it did nothing. Settle the
   * waiting ones the new mode covers. Questions and plan approvals are yours
   * to answer, never a permission the mode can grant.
   */
  #settleCoveredBy(mode) {
    const covered = (tool) => {
      if (tool === 'AskUserQuestion' || tool === 'ExitPlanMode') return false;
      return mode === 'bypassPermissions' || (mode === 'acceptEdits' && EDIT_TOOLS.has(tool));
    };
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      if (!covered(pending.toolName)) continue;
      pending.settle({ behavior: 'allow' });
      this.#emit({ kind: 'permission-settled', requestId, text: 'Allowed by the new permission mode.' });
    }
  }

  /** Ask the renderer for a decision; resolved later by respondToPermission(). */
  #askPermission(toolName, input, { signal, suggestions } = {}) {
    // The sub-chat card is itself the question, so the call needs no permission card.
    if (toolName === subChats.TOOL_ID) return Promise.resolve({ behavior: 'allow' });
    const { requestId, settle, answer } = waitForCard(this.pendingPermissions, { suggestions, toolName });
    signal?.addEventListener('abort', () => settle({ behavior: 'deny', message: 'Cancelled before a decision was made.' }));
    this.#emit({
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
    const pending = this.pendingPermissions.get(requestId);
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
   * An MCP server asks for input: a sign-in page to open (url) or a few
   * fields (form). The card answers through respondToElicitation(); a stop,
   * a close or the CLI withdrawing it cancels. The SDK's onElicitation;
   * public so tests can call it the same way.
   */
  askElicitation(request, { signal } = {}) {
    if (signal?.aborted) return Promise.resolve({ action: 'cancel' });
    const shown = elicitationOf(request);
    const { requestId, settle, answer } = waitForCard(this.pendingElicitations, { mode: shown.mode, fields: shown.fields });
    signal?.addEventListener('abort', () => {
      if (settle({ action: 'cancel' })) this.#emit({ kind: 'mcp-elicitation-settled', requestId, text: 'No longer waiting: the connector withdrew it.' });
    });
    this.#emit({ kind: 'mcp-elicitation', requestId, ...shown });
    return answer;
  }

  /**
   * The person's answer on an elicitation card. A form's content is checked
   * against the fields it asked for. Returns { ok, error }.
   * @param {{action:'accept'|'decline'|'cancel', content?:object}} answer
   */
  respondToElicitation(requestId, { action, content } = {}) {
    const pending = this.pendingElicitations.get(requestId);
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

  /** Consume the SDK message stream and translate it into UI events. */
  async #pump() {
    try {
      for await (const message of this.query) {
        if (this.disposed) break;
        this.#translate(message);
      }
    } catch (err) {
      if (!this.disposed) this.#emit({ kind: 'error', text: errText(err) });
    } finally {
      this.busy = false;
      if (!this.disposed) this.#emit({ kind: 'closed' });
    }
  }

  /**
   * Apply one SDK message: its state changes first, then its events. The
   * reading itself is messages.js `translate`, shared in part with replay.
   */
  #translate(message) {
    const { events, updates } = translate(message, {
      busy: this.busy,
      terminalCommands: this.terminalCommands,
      holdExpiryMs: this.holdExpiryMs,
      costBase: this.costBase,
    });
    const { contextUsed, ...fields } = updates;
    // Only these fields: sessionId, terminalCommands, busy, backgroundTasks.
    Object.assign(this, fields);
    if (contextUsed) this.context = { ...this.context, used: contextUsed };
    for (const event of events) this.#emit(event);
  }

  /** A reply in progress, or subagents and commands still running after it. */
  get working() {
    return this.busy || this.backgroundTasks > 0;
  }

  send(text, attachments) {
    if (this.disposed) throw new Error('This conversation has been closed.');
    // The id lets a message still waiting in Claude Code's queue be taken back.
    const uuid = randomUUID();
    this.#pushUser(buildContent(text, attachments), uuid);
    return uuid;
  }

  /** Take a queued message back before it runs. False once it has started. */
  cancelQueued(uuid) {
    return this.#call(async (q) => Boolean(await q.cancelAsyncMessage?.(uuid)), false);
  }

  /** The person's answer on a sub-chat card. */
  respondToSubChat(requestId, choice, title) {
    return this.proposals.respond(requestId, choice, title);
  }

  /** Answer every waiting card: permission requests are denied with `message`, sub-chat cards dismissed. */
  #denyAll(message) {
    this.proposals.dismissAll();
    for (const [, pending] of this.pendingPermissions) pending.settle({ behavior: 'deny', message });
    this.pendingPermissions.clear();
    for (const [requestId, pending] of [...this.pendingElicitations]) {
      pending.settle({ action: 'cancel' });
      this.#emit({ kind: 'mcp-elicitation-settled', requestId, text: 'Cancelled.' });
    }
  }

  async interrupt() {
    this.#denyAll('Interrupted by the user.');
    try {
      await this.query?.interrupt();
    } catch {
      /* already stopped */
    }
    this.busy = false;
  }

  /**
   * Stop one subagent or background command and leave the chat running. The
   * CLI then reports the task as stopped through its own events. Returns { ok, error }.
   */
  async stopTask(taskId) {
    if (typeof this.query?.stopTask !== 'function') return { ok: false, error: 'This chat cannot stop a single task.' };
    return this.#attempt(async () => {
      await this.query.stopTask(taskId);
    });
  }

  /** The /context breakdown. 'summary' avoids per-category token-count calls. */
  async getContextUsage(detail = 'summary') {
    if (!this.query) return null;
    try {
      const response = await this.query.getContextUsage({ detail });
      const usage = response?.context_usage ?? response ?? null;
      const window = usage?.maxTokens ?? usage?.max_tokens;
      const used = usage?.totalTokens ?? usage?.total_tokens;
      if (typeof window === 'number' && typeof used === 'number') this.context = { window, used };
      return usage;
    } catch (err) {
      return { error: errText(err) };
    }
  }

  /** The account this chat is signed in with (accountOf), or null when the SDK cannot say. */
  accountInfo() {
    return this.#call(async (q) => accountOf(await q.accountInfo()), null);
  }

  /**
   * The plan's usage windows (planUsageOf), or null. The SDK marks this call
   * experimental, so it is feature-detected and any failure reads as unknown.
   */
  planUsage() {
    return this.#call(async (q) => planUsageOf(await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })), null);
  }

  /**
   * Live connector states: connected / failed / needs-auth / pending, with
   * what the connector popup shows. Its config can hold tokens (headers, env,
   * a key in the URL), so only the kind and a bare address leave this process.
   */
  mcpServerStatus() {
    return this.#call(async (q) => ((await q.mcpServerStatus()) ?? []).filter((s) => s.name !== subChats.SERVER).map(connectorOf), []);
  }

  /** Connect one MCP server again: after a failure, or once you have signed in to it. */
  async reconnectMcp(name) {
    if (!this.query) return { ok: false, error: 'This chat is not attached.' };
    return this.#attempt(async () => {
      await this.query.reconnectMcpServer(name);
    });
  }

  /**
   * Start an MCP server's OAuth sign-in (mcpAuthOf). Undocumented in the SDK
   * types, so feature-detected. With no redirectUri the CLI listens on
   * localhost for the browser's redirect itself and reconnects when done.
   */
  async mcpAuthenticate(name) {
    if (!this.query) return { ok: false, error: 'This chat is not attached.' };
    if (typeof this.query.mcpAuthenticate !== 'function') return { ok: false, unsupported: true, error: 'This Claude Code cannot start a sign-in.' };
    try {
      return mcpAuthOf(await this.query.mcpAuthenticate(name));
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
  }

  /** Slash commands and skills this chat can run, for the composer's / list. */
  supportedCommands() {
    return this.#call(async (q) => usableCommands(await q.supportedCommands(), this.terminalCommands), []);
  }

  /** Compaction runs as a slash command on the normal input channel (compactText). */
  compact(instructions) {
    if (this.disposed) return false;
    this.#pushUser([{ type: 'text', text: compactText(instructions) }]);
    return true;
  }

  /** Switch model and/or effort for the next turn without restarting the chat. */
  async setModelAndEffort({ model, effort } = {}) {
    if (!this.query) return false;
    try {
      if (model !== undefined) {
        this.model = model || undefined;
        await this.query.setModel(model || undefined);
      }
      if (effort !== undefined) {
        this.effort = effort || undefined;
        await this.query.applyFlagSettings({ effortLevel: effort || null });
      }
      return true;
    } catch (err) {
      this.#emit({ kind: 'notice', level: 'warn', text: `Could not change model or effort: ${errText(err)}` });
      return false;
    }
  }

  /**
   * Put files back the way they were at one of your messages. `dryRun`
   * previews what would change without touching anything.
   */
  async rewindFiles(userMessageId, { dryRun = false } = {}) {
    if (!this.query) return { canRewind: false, error: 'This chat is not attached.' };
    try {
      return await this.query.rewindFiles(userMessageId, { dryRun });
    } catch (err) {
      return { canRewind: false, error: errText(err) };
    }
  }

  /** Turn one MCP server on or off for this chat. */
  async toggleMcp(name, enabled) {
    if (!this.query) return false;
    try {
      await this.query.toggleMcpServer(name, Boolean(enabled));
      return true;
    } catch (err) {
      this.#emit({ kind: 'notice', level: 'warn', text: `Could not turn ${name} ${enabled ? 'on' : 'off'}: ${errText(err)}` });
      return false;
    }
  }

  /** Models this backend offers, for the picker. */
  supportedModels() {
    return this.#call(async (q) => ((await q.supportedModels()) || []).map(modelOf), []);
  }

  /** Returns { ok, error }: a refused mode must be reported, not silently kept in the picker. */
  setPermissionMode(mode) {
    return this.#attempt(async () => {
      await this.query?.setPermissionMode(mode);
      this.permissionMode = mode;
      this.#settleCoveredBy(mode);
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.#denyAll('Conversation closed.');
    this.queue.close();
    try {
      this.query?.close();
    } catch {
      /* already closed */
    }
    // close() ends stdin and lets the CLI exit; make sure its whole tree goes.
    if (this.pid) procs.killTree(this.pid, 3000);
  }
}

module.exports = { Conversation };
