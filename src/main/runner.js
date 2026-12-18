'use strict';
/**
 * Conversation runner: one long-lived Claude Code query per chat.
 *
 * Each Conversation keeps a streaming input queue open, which is what lets a
 * single query serve many turns and makes `canUseTool` available for the
 * in-chat permission cards. How the query is set up lives in chat-options.js,
 * the readers for what the SDK replies in sdk-shapes.js, and the permission
 * and elicitation cards in chat-cards.js.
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
const { SUBAGENT_USES, DEFAULT_HOLD_MS, readSettings, defaultModelOf, dialogExpiryMs, applyChatEnv, queryOptions } = require('./chat-options');
const { accountOf, planUsageOf, connectorOf, modelOf, mcpAuthOf } = require('./sdk-shapes');
const { ChatCards } = require('./chat-cards');

/** An error as text. */
const errText = (err) => err?.message || String(err);

class Conversation {
  /**
   * @param {object} opts
   * @param {string} opts.profileId  a provider id
   * @param {string} opts.cwd        working directory for the session
   * @param {string} [opts.resume]   session id to resume
   * @param {(event:object)=>void} opts.emit  sink for normalized UI events
   * @param {number|null} [opts.compactAt]   auto-compact window in tokens; unset keeps Claude Code's
   * @param {string} [opts.subagentModel]   'inherit' | 'haiku' | 'sonnet' | 'opus'
   * @param {string[]} [opts.mcpOff]        connectors to switch off before the first turn
   * @param {string[]} [opts.allowTools]    tools from UNUSED_TOOLS this chat turned on, e.g. Artifact
   */
  constructor({ profileId, cwd, resume, permissionMode = 'default', model, effort, compactAt, subagentModel, mcpOff, advancedTools, allowTools, subagentsWait = true, subagentUse = 'needed', emit }) {
    this.id = randomUUID();
    this.model = model || undefined;
    this.effort = effort || undefined;
    this.profileId = profileId;
    this.cwd = cwd;
    this.resume = resume || undefined;
    this.permissionMode = permissionMode;
    this.compactAt = compactAt || null;
    this.subagentModel = subagentModel || 'inherit';
    this.mcpOff = Array.isArray(mcpOff) ? mcpOff : [];
    this.advancedTools = Boolean(advancedTools);
    this.subagentsWait = subagentsWait !== false;
    this.subagentUse = SUBAGENT_USES.includes(subagentUse) ? subagentUse : 'needed';
    this.allowTools = Array.isArray(allowTools) ? allowTools : [];
    this.emit = emit;

    this.sessionId = resume || null;
    this.queue = new InputQueue();
    this.query = null;
    this.cards = new ChatCards((event) => this.#emit(event));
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
      subagentModel: subagentModelFor(this.profileId, this.subagentModel),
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
        canUseTool: (toolName, input, opts) => this.cards.askPermission(toolName, input, opts),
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

  /**
   * Name this chat. One control call (`rename_session`, an internal SDK call
   * not in its types) writes the title into the transcript, which is the
   * sidebar's title, and renames Claude Code's live session, the name other
   * sessions see. `source` 'host' is a name the person chose (Claude Code's
   * nameSource 'user'); 'model' an automatic one (nameSource 'hook'). Claude
   * Code lets a later automatic name replace the person's, so it is refused
   * here once the person has named the chat. Returns { ok, error }.
   */
  async rename(title, source = 'host') {
    // Internal SDK call: feature-detected, so an SDK without it falls back to
    // the transcript-only rename (sessions.rename) in chat-names.js.
    if (typeof this.query?.renameSession !== 'function') {
      return { ok: false, unsupported: true, error: 'This version of Claude Code cannot rename a running chat.' };
    }
    if (source === 'host') this.userNamed = true;
    else if (this.userNamed) return { ok: false, error: 'This chat already has a name you gave it.' };
    return this.#attempt(async () => {
      await this.query.renameSession(title, this.sessionId || undefined, source);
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

  /** The person's answer on a permission card (ChatCards.respondToPermission). */
  respondToPermission(requestId, decision, message, updatedInput) {
    return this.cards.respondToPermission(requestId, decision, message, updatedInput);
  }

  /** The SDK's onElicitation (ChatCards.askElicitation); public so tests can call it the same way. */
  askElicitation(request, opts) {
    return this.cards.askElicitation(request, opts);
  }

  /** The person's answer on an elicitation card (ChatCards.respondToElicitation). Returns { ok, error }. */
  respondToElicitation(requestId, answer) {
    return this.cards.respondToElicitation(requestId, answer);
  }

  /** The person's answer on a sub-chat card. */
  respondToSubChat(requestId, choice, title) {
    return this.proposals.respond(requestId, choice, title);
  }

  async interrupt() {
    this.proposals.dismissAll();
    this.cards.denyAll('Interrupted by the user.');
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
      this.cards.settleCoveredBy(mode);
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.proposals.dismissAll();
    this.cards.denyAll('Conversation closed.');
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
