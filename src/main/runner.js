'use strict';
/**
 * Conversation runner: one long-lived Claude Code query per chat.
 *
 * The Agent SDK is ESM-only, so it is loaded through a cached dynamic import.
 * Each Conversation keeps a streaming input queue open, which is what lets a
 * single query serve many turns and makes `canUseTool` available for the
 * in-chat permission cards.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveProfile, modelFor, getProvider } = require('./profiles');
const { claudeBinary } = require('./cli-binary');
const { replyBudget, capReply, DEFAULT_WINDOW } = require('./reply-cap');
const procs = require('./procs');
const toolStore = require('./tool-store');
const sessions = require('./sessions');
const { pickTier } = require('./subagent-tier');
const { parseTaskNotification } = require('./task-notes');
const subChats = require('./sub-chats');

let sdkPromise = null;
/** Load (once) the ESM Agent SDK from CommonJS. */
function sdk() {
  if (!sdkPromise) sdkPromise = import('@anthropic-ai/claude-agent-sdk');
  return sdkPromise;
}

/**
 * Limits for what flows into a chat's context. Command output past
 * BASH_OUTPUT_MAX_CHARS (Claude Code's default is 30,000) is saved to a file
 * the model can still read.
 *
 * MCP replies are the app's to shrink. Claude Code replaces any reply over
 * MAX_MCP_OUTPUT_TOKENS with a bare pointer to a file before hooks run, so
 * the model sees nothing of it and spends turns searching the file. Raised
 * high, the raw reply reaches the PostToolUse hook, which compresses it by
 * kind to the reply budget and saves the full copy itself. Only a reply past
 * this ceiling still gets Claude Code's pointer.
 */
const BASH_OUTPUT_MAX_CHARS = 12_000;
const MCP_HANDOFF_TOKENS = 500_000;
/** A file read past this many tokens is refused, and Claude reads the parts it needs. */
const FILE_READ_MAX_TOKENS = 10_000;

/**
 * Built-in tools this app has no use for. Their definitions are sent with
 * every request: measured, Artifact alone is 12.4k tokens and these together
 * about 18k of the 24k "System tools", re-read on every round trip. The
 * advancedTools pref brings them back.
 */
const UNUSED_TOOLS = [
  'Artifact', 'ArtifactComments', 'ArtifactData', 'DesignSync', 'Workflow', 'ScheduleWakeup',
  'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'PushNotification', 'PublishPlugin',
  'ShareOnboardingGuide', 'ReportFindings', 'ListAgents', 'SendMessage', 'McpTaskCheck',
];

/** Claude Code refuses an auto-compact window smaller than this. */
const MIN_COMPACT_WINDOW = 100_000;

/**
 * Added to Claude Code's own system prompt for every chat. Long comments are
 * paid for twice: as output when written, then as input every time the file
 * is read back. Kept short and fixed, so it never disturbs the prompt cache.
 */
const CHAT_STYLE = 'Code comments: add one only where the reason is not obvious from the code itself, and keep it '
  + 'to a short line. No paragraph docblocks, no restating what the code does, no comments about the change you made.';

/**
 * How readily Claude delegates. A subagent starts with fresh context of its
 * own and its report then lands in the chat too, so for focused work doing it
 * directly is cheaper and easier to follow.
 */
const SUBAGENT_POLICY = {
  needed: ' Subagents: do the work yourself unless it is large and separable (a broad search across many files, '
    + 'or several independent investigations run side by side), or the user or a skill asks for subagents.',
  free: '',
  off: ' Subagents are turned off in this app: do every part of the work yourself, one step after another.',
};

/** Asked of every subagent, because its whole report stays in the chat's context. */
const SUBAGENT_BRIEF = 'Your final report is added to the parent chat and stays in its context for the rest '
  + 'of the chat. Keep it under about 400 words: conclusions first, with file:line references. Do not paste '
  + 'file contents, long logs or command output the parent can read itself.';

const TIER_RANK = { haiku: 0, sonnet: 1, opus: 2 };
/** The tier a model name belongs to; an unknown or unset one counts as the most expensive. */
const tierOf = (model) => (/haiku/i.test(model || '') ? 'haiku' : /sonnet/i.test(model || '') ? 'sonnet' : 'opus');

/**
 * The model subagents get when their definition names none. A cheaper tier
 * than the chat's own is used; a chat already on that tier or below keeps
 * its own model, so a Haiku chat never pays for Sonnet subagents.
 */
function subagentModelFor(profileId, chatModel, wanted) {
  // 'auto' picks per task in the PreToolUse hook; Sonnet is the default under it.
  if (wanted === 'auto') wanted = 'sonnet';
  if (!wanted || wanted === 'inherit' || !(wanted in TIER_RANK)) return null;
  if (TIER_RANK[wanted] >= TIER_RANK[tierOf(chatModel)]) return null;
  const name = modelFor(profileId, wanted);
  // A gateway names its own models; with none set for this tier, the bare
  // alias may not exist there, so subagents keep the chat's model.
  if (name === wanted && getProvider(profileId)?.type === 'gateway') return null;
  return name;
}

/** The model a chat runs when the picker is on Default: the provider's, else settings.json's. */
function defaultModelOf(env, configDir) {
  if (env.ANTHROPIC_MODEL) return env.ANTHROPIC_MODEL;
  try {
    return JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')).model || undefined;
  } catch {
    return undefined;
  }
}

/** Last resort when compression throws: the reply as text, cut to the budget. */
function hardCut(response, budgetTokens) {
  const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
  const limit = budgetTokens * 2;
  if (text.length <= limit) return null;
  return `${text.slice(0, limit)}\n\n[Reply cut to ${limit.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters.]`;
}

const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** Push-driven async iterable used as the query's streaming input. */
class InputQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }

  push(item) {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close() {
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** Build Messages API content blocks from typed text plus any attachments. */
function buildContent(text, attachments = []) {
  const blocks = [];
  const notes = [];

  for (const file of attachments) {
    const ext = path.extname(file).toLowerCase();
    const mediaType = IMAGE_TYPES[ext];
    if (mediaType) {
      try {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: fs.readFileSync(file).toString('base64') },
        });
        continue;
      } catch {
        /* fall through to a path mention */
      }
    }
    // Non-images are handed over as paths: Claude Code's own file tools read
    // them, which keeps large files out of the prompt.
    notes.push(file);
  }

  let prompt = text || '';
  if (notes.length) {
    const list = notes.map((f) => `- ${f}`).join('\n');
    prompt = `${prompt}${prompt ? '\n\n' : ''}Attached file${notes.length > 1 ? 's' : ''}:\n${list}`;
  }
  if (prompt.trim() || !blocks.length) blocks.push({ type: 'text', text: prompt });
  return blocks;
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
    this.subagentUse = subagentUse in SUBAGENT_POLICY ? subagentUse : 'needed';
    // Tools from UNUSED_TOOLS this chat turned on, e.g. Artifact for "Generate artifact".
    this.allowTools = Array.isArray(allowTools) ? allowTools : [];
    this.emit = emit;

    this.sessionId = resume || null;
    this.queue = new InputQueue();
    this.query = null;
    this.pendingPermissions = new Map();
    this.proposals = new subChats.Proposals((event) => this.#emit(event));
    this.busy = false;
    this.disposed = false;
    /** Latest context reading, for sizing the MCP reply cap. */
    this.context = { window: DEFAULT_WINDOW, used: 0 };
  }

  /**
   * PostToolUse hook: compress a big MCP reply by kind. A lossy cut keeps the
   * full reply in a local file the shortened one points to.
   */
  async #capMcpReply(input) {
    const save = (text) => toolStore.save(toolStore.root(), text, { tool: input?.tool_name });
    // Room is counted to where this chat compacts, not to the end of a 1M window.
    // A subagent has a context of its own, so the chat's fullness says nothing about it.
    const window = this.compactAt ? Math.min(this.context.window, this.compactAt) : this.context.window;
    const budget = input?.agent_id ? replyBudget({ window: DEFAULT_WINDOW, used: 0 }) : replyBudget({ window, used: this.context.used });
    let capped;
    try {
      capped = capReply(input?.tool_response, budget, save);
    } catch (err) {
      // Claude Code no longer caps these replies itself, so a failure here
      // must still cut, never pass the raw reply through.
      capped = hardCut(input?.tool_response, budget);
      this.#emit({ kind: 'stderr', text: `Reply compression failed, cut instead: ${err?.message || err}` });
    }
    if (!capped) return { continue: true };
    this.#emit({ kind: 'notice', level: 'info', text: `Compressed a large ${input.tool_name} reply to save context.` });
    return { continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: capped } };
  }

  /**
   * PreToolUse on the Agent tool. Subagents run in the background by default,
   * so Claude ended its turn with an answer before their findings came back,
   * and each one woke the chat again as it finished. Made to wait, several
   * started together still run side by side and the answer comes after all.
   * Under 'auto' it also names the model the task needs.
   */
  async #pickSubagentModel(input) {
    const tool = input?.tool_input || {};
    const updated = { ...tool };
    if (this.subagentsWait && tool.run_in_background !== false) updated.run_in_background = false;
    const pick = this.subagentModel === 'auto' ? pickTier(tool, this.model || this.chatModel) : null;
    if (pick) {
      updated.model = pick.tier;
      this.#emit({ kind: 'notice', level: 'info', text: `Subagent "${tool.description || 'task'}" runs on ${pick.tier[0].toUpperCase()}${pick.tier.slice(1)}: ${pick.why}.` });
    }
    if (updated.run_in_background === tool.run_in_background && updated.model === tool.model) return { continue: true };
    return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updated } };
  }

  #emit(event) {
    if (!this.disposed) this.emit({ conversationId: this.id, ...event });
  }

  /** Resolve the profile, open the query and start pumping messages. */
  async start() {
    const { env, extraArgs, settings, warnings, profile } = resolveProfile(this.profileId);
    for (const text of warnings) this.#emit({ kind: 'notice', level: 'warn', text });

    // Compact well before a 1M window fills: every turn re-sends the whole history.
    if (this.compactAt >= MIN_COMPACT_WINDOW) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.round(this.compactAt));
    env.MAX_MCP_OUTPUT_TOKENS = String(MCP_HANDOFF_TOKENS);
    env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = String(FILE_READ_MAX_TOKENS);
    const chatModel = this.model || defaultModelOf(env, profile.configDir);
    this.chatModel = chatModel;
    const subModel = subagentModelFor(this.profileId, chatModel, this.subagentModel);
    if (subModel) env.CLAUDE_CODE_SUBAGENT_MODEL = subModel;

    const sdkModule = await sdk();
    const { query } = sdkModule;
    const { z } = await import('zod');
    // What the chat had already cost: Claude Code's totals continue from it.
    this.costBase = this.resume ? await sessions.savedCostTotal(this.profileId, this.resume) : 0;
    // Tell the SDK where the binary really is. Left to itself it resolves the
    // copy inside app.asar, which cannot be executed — `spawn ENOTDIR`.
    const executable = claudeBinary();
    if (!executable) {
      this.#emit({
        kind: 'notice',
        level: 'warn',
        text: 'Could not find the Claude Code binary that ships with the SDK; letting the SDK look for it.',
      });
    }
    this.query = query({
      prompt: this.queue,
      options: {
        cwd: this.cwd,
        env,
        extraArgs,
        // Where full copies of compressed replies go, so reading one back needs no permission card.
        additionalDirectories: [toolStore.ensureDir(toolStore.root())],
        // One settings object: the SDK's `settings` option replaces a --settings flag.
        settings: { ...settings, bashOutputMaxChars: BASH_OUTPUT_MAX_CHARS },
        ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
        resume: this.resume,
        permissionMode: this.permissionMode,
        // Lets the picker's "Bypass" work mid-chat. Without it Claude Code
        // refuses the switch; nothing is bypassed unless that mode is chosen.
        allowDangerouslySkipPermissions: true,
        // Left unset, the CLI's own settings decide; set, the chat's picker does.
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: CHAT_STYLE + SUBAGENT_POLICY[this.subagentUse] + subChats.GUIDANCE },
        mcpServers: { [subChats.SERVER]: subChats.buildServer(sdkModule, z, this.proposals) },
        disallowedTools: [
          ...(this.advancedTools ? [] : UNUSED_TOOLS.filter((t) => !this.allowTools.includes(t))),
          ...(this.subagentUse === 'off' ? ['Agent', 'Task'] : []),
        ],
        // Back up each file before Claude changes it, so a rewind can put
        // files back the way they were at any of your messages.
        enableFileCheckpointing: true,
        // Match the CLI: load user/project/local settings, CLAUDE.md, plugins, skills.
        settingSources: ['user', 'project', 'local'],
        canUseTool: (toolName, input, opts) => this.#askPermission(toolName, input, opts),
        hooks: {
          PostToolUse: [{ matcher: '^mcp__', hooks: [(input) => this.#capMcpReply(input)] }],
          PreToolUse: [{ matcher: '^(Task|Agent)$', hooks: [(input) => this.#pickSubagentModel(input)] }],
          SubagentStart: [{
            hooks: [async () => ({
              continue: true,
              hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: SUBAGENT_BRIEF },
            })],
          }],
        },
        stderr: (chunk) => {
          const text = String(chunk).trim();
          if (text) this.#emit({ kind: 'stderr', text });
        },
        // Started in its own process group, so stopping the chat also stops
        // the MCP servers and commands it started.
        spawnClaudeCodeProcess: (opts) =>
          procs.spawnTracked(opts, {
            onSpawn: (pid) => (this.pid = pid),
            onStderr: (chunk) => {
              const text = chunk.trim();
              if (text) this.#emit({ kind: 'stderr', text });
            },
          }),
      },
    });

    this.#emit({ kind: 'started', profile: profile.id, cwd: this.cwd });
    this.#pump();
    // Connectors go off before the first message is handed over, so its
    // request already has the right tool list (switching later rewrites the
    // cached prompt once), without making the chat wait to open.
    this.switching = this.#switchOff(this.mcpOff).finally(() => {
      this.switching = null;
    });
    return { conversationId: this.id, profile: profile.id, cwd: this.cwd };
  }

  /** Switch connectors off quietly: a name this provider does not load is not an error. */
  async #switchOff(names) {
    if (!names.length) return;
    let timer;
    const all = Promise.all(names.map((name) => this.query.toggleMcpServer(name, false).catch(() => {})));
    await Promise.race([all, new Promise((resolve) => (timer = setTimeout(resolve, 8000)))]);
    clearTimeout(timer);
  }

  /** Hand a message to Claude Code, after any start-up connector switches. */
  #push(message) {
    if (this.switching) this.switching.then(() => this.queue.push(message));
    else this.queue.push(message);
  }

  /**
   * A mode change applies to the calls that follow, but a card already
   * waiting kept waiting, so the switch looked like it did nothing. Settle the
   * waiting ones the new mode covers. Questions and plan approvals are yours
   * to answer, never a permission the mode can grant.
   */
  #settleCoveredBy(mode) {
    const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    const covered = (tool) => {
      if (tool === 'AskUserQuestion' || tool === 'ExitPlanMode') return false;
      if (mode === 'bypassPermissions') return true;
      return mode === 'acceptEdits' && EDITS.has(tool);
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
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const settle = (result) => {
        if (!this.pendingPermissions.has(requestId)) return;
        this.pendingPermissions.delete(requestId);
        resolve(result);
      };
      this.pendingPermissions.set(requestId, { settle, suggestions, toolName });

      signal?.addEventListener('abort', () =>
        settle({ behavior: 'deny', message: 'Cancelled before a decision was made.' }),
      );

      this.#emit({
        kind: 'permission-request',
        requestId,
        toolName,
        input,
        suggestions,
        ...(toolName === 'ExitPlanMode' ? { planText: planTextOf(input) } : {}),
      });
    });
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
    } else if (decision === 'allow-always') {
      // Claude Code often sends no suggestion for connector tools; applying an
      // empty list saved nothing, so the same tool asked again. Then the rule
      // is this tool, for this chat.
      const rules = pending.suggestions?.length
        ? pending.suggestions
        : [{ type: 'addRules', rules: [{ toolName: pending.toolName }], behavior: 'allow', destination: 'session' }];
      pending.settle({
        behavior: 'allow',
        updatedPermissions: rules,
        ...(updatedInput ? { updatedInput } : {}),
      });
    } else {
      pending.settle({ behavior: 'allow', ...(updatedInput ? { updatedInput } : {}) });
    }
    return true;
  }

  /** Consume the SDK message stream and translate it into UI events. */
  async #pump() {
    try {
      for await (const message of this.query) {
        if (this.disposed) break;
        this.#translate(message);
      }
    } catch (err) {
      if (!this.disposed) this.#emit({ kind: 'error', text: err?.message || String(err) });
    } finally {
      this.busy = false;
      if (!this.disposed) this.#emit({ kind: 'closed' });
    }
  }

  #translate(message) {
    // Which lane a frame belongs to: null is the main thread, anything else is
    // the tool_use id of the Task call whose subagent produced it. Without this
    // every subagent's text and tool calls land in the main transcript.
    const lane = message.parent_tool_use_id ?? null;

    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          this.sessionId = message.session_id;
          this.#emit({
            kind: 'init',
            sessionId: message.session_id,
            model: message.model,
            cwd: message.cwd,
            toolCount: (message.tools || []).length,
            slashCommands: message.slash_commands || [],
            mcpServers: (message.mcp_servers || []).filter((s) => s.name !== subChats.SERVER).map((s) => ({
              name: s.name,
              status: s.status,
              source: s.source ?? null,
            })),
            skillCount: (message.skills || []).length,
            plugins: (message.plugins || []).map((p) => p.name),
            version: message.claude_code_version,
          });
        } else if (message.subtype === 'background_tasks_changed') {
          this.backgroundTasks = (message.tasks || []).length;
          this.#emit({
            kind: 'background-tasks',
            tasks: (message.tasks || []).map((t) => ({
              taskId: t.task_id,
              taskType: t.task_type,
              subagentType: t.subagent_type ?? null,
              description: t.description,
            })),
          });
        } else if (message.subtype === 'task_started') {
          // Announces a subagent before its frames arrive, with the metadata
          // needed to label the subsession.
          this.#emit({
            kind: 'task-started',
            taskId: message.task_id,
            toolId: message.tool_use_id ?? null,
            parentTaskId: message.parent_task_id ?? null,
            description: message.description,
            subagentType: message.subagent_type ?? null,
            taskType: message.task_type ?? null,
            spawnDepth: message.spawn_depth ?? null,
          });
        }
        return;

      case 'stream_event': {
        const event = message.event;
        if (event?.type === 'content_block_delta') {
          const delta = event.delta;
          if (delta?.type === 'text_delta') {
            this.#emit({ kind: 'delta', channel: 'text', text: delta.text, lane });
          } else if (delta?.type === 'thinking_delta') {
            this.#emit({ kind: 'delta', channel: 'thinking', text: delta.thinking, lane });
          }
        }
        return;
      }

      case 'assistant': {
        // Keep the reading the MCP reply cap sizes against current mid-turn,
        // not only at the start: many tool calls can run in one turn.
        const u = lane === null ? message.message?.usage : null;
        if (u && typeof u.input_tokens === 'number') {
          const used = u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
          if (used > 0) this.context = { ...this.context, used };
        }
        for (const block of message.message.content || []) {
          if (block.type === 'text') {
            this.#emit({ kind: 'assistant-text', text: block.text, lane, uuid: message.uuid || null });
          } else if (block.type === 'thinking') {
            this.#emit({ kind: 'assistant-thinking', text: block.thinking, lane });
          } else if (block.type === 'tool_use') {
            this.#emit({ kind: 'tool-use', toolId: block.id, name: block.name, input: block.input, lane });
          }
        }
        return;
      }

      case 'user': {
        // Tool results arrive as user-role messages.
        const content = message.message?.content;
        const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
        for (const block of blocks) {
          if (block.type === 'text') {
            const note = parseTaskNotification(block.text);
            if (note && (note.toolId || note.summary)) this.#emit({ kind: 'task-result', ...note });
            continue;
          }
          if (block.type !== 'tool_result') continue;
          this.#emit({
            kind: 'tool-result',
            toolId: block.tool_use_id,
            isError: Boolean(block.is_error),
            text: renderToolResult(block.content),
            lane,
          });
        }
        return;
      }

      case 'result':
        this.busy = false;
        this.#emit({
          kind: 'turn-end',
          subtype: message.subtype,
          // Spent since this chat was opened here; lifetime is the chat's whole total.
          costUsd: Math.max(0, (message.total_cost_usd || 0) - (this.costBase || 0)),
          lifetimeCostUsd: message.total_cost_usd,
          durationMs: message.duration_ms,
          usage: message.usage,
          isError: message.is_error,
          text: message.subtype === 'success' ? undefined : message.result,
        });
        return;

      case 'command_lifecycle':
        // What became of a message sent while Claude worked: queued, then
        // started (usually read mid-reply, at Claude's next step), completed or cancelled.
        this.#emit({ kind: 'command-state', uuid: message.command_uuid, state: message.state });
        return;

      case 'status':
      case 'tool_progress':
        return;

      default:
        return;
    }
  }

  /** A reply in progress, or subagents and commands still running after it. */
  get working() {
    return this.busy || this.backgroundTasks > 0;
  }

  send(text, attachments) {
    if (this.disposed) throw new Error('This conversation has been closed.');
    this.busy = true;
    // The id lets a message still waiting in Claude Code's queue be taken back.
    const uuid = randomUUID();
    this.#push({
      type: 'user',
      uuid,
      message: { role: 'user', content: buildContent(text, attachments) },
      parent_tool_use_id: null,
      // Stamp provenance: this really is keyboard input from the person.
      origin: { kind: 'human' },
    });
    this.#emit({ kind: 'turn-start' });
    return uuid;
  }

  /** Take a queued message back before it runs. False once it has started. */
  async cancelQueued(uuid) {
    try {
      return Boolean(await this.query?.cancelAsyncMessage?.(uuid));
    } catch {
      return false;
    }
  }

  /** The person's answer on a sub-chat card. */
  respondToSubChat(requestId, choice, title) {
    return this.proposals.respond(requestId, choice, title);
  }

  async interrupt() {
    this.proposals.dismissAll();
    for (const [, pending] of this.pendingPermissions) {
      pending.settle({ behavior: 'deny', message: 'Interrupted by the user.' });
    }
    this.pendingPermissions.clear();
    try {
      await this.query?.interrupt();
    } catch {
      /* already stopped */
    }
    this.busy = false;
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
      return { error: err?.message || String(err) };
    }
  }

  /** Live connector states: connected / failed / needs-auth / pending. */
  async mcpServerStatus() {
    if (!this.query) return [];
    try {
      return ((await this.query.mcpServerStatus()) ?? []).filter((s) => s.name !== subChats.SERVER);
    } catch {
      return [];
    }
  }

  /**
   * Compaction runs as a slash command on the normal input channel. The
   * instructions steer the summary: keep what the next turns need, drop what
   * can be fetched again.
   */
  compact() {
    if (this.disposed) return false;
    this.busy = true;
    const steer = 'Keep: the current goal, decisions made and why, open tasks, file paths and names touched, '
      + 'unresolved errors. Condense: finished work to one line each. Drop: raw tool output, file contents '
      + 'and logs that can be read again.';
    this.#push({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: `/compact ${steer}` }] },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
    this.#emit({ kind: 'turn-start' });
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
      this.#emit({ kind: 'notice', level: 'warn', text: `Could not change model or effort: ${err?.message || err}` });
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
      return { canRewind: false, error: err?.message || String(err) };
    }
  }

  /** Turn one MCP server on or off for this chat. */
  async toggleMcp(name, enabled) {
    if (!this.query) return false;
    try {
      await this.query.toggleMcpServer(name, Boolean(enabled));
      return true;
    } catch (err) {
      this.#emit({ kind: 'notice', level: 'warn', text: `Could not turn ${name} ${enabled ? 'on' : 'off'}: ${err?.message || err}` });
      return false;
    }
  }

  /** Models this backend offers, for the picker. */
  async supportedModels() {
    if (!this.query) return [];
    try {
      return ((await this.query.supportedModels()) || []).map((m) => ({
        value: m.value,
        label: m.displayName || m.value,
        resolved: m.resolvedModel || '',
        description: m.description || '',
        efforts: m.supportsEffort ? m.supportedEffortLevels || [] : [],
      }));
    } catch {
      return [];
    }
  }

  /** Returns { ok, error }: a refused mode must be reported, not silently kept in the picker. */
  async setPermissionMode(mode) {
    try {
      await this.query?.setPermissionMode(mode);
      this.permissionMode = mode;
      this.#settleCoveredBy(mode);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.proposals.dismissAll();
    for (const [, pending] of this.pendingPermissions) {
      pending.settle({ behavior: 'deny', message: 'Conversation closed.' });
    }
    this.pendingPermissions.clear();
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

/**
 * The plan behind an ExitPlanMode call. The CLI has sent it inline as `plan`
 * and, in newer versions, as a path to a plan file, so both are tried. A
 * missing or unreadable file yields '' and the card falls back to the input.
 */
function planTextOf(input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.plan === 'string' && input.plan.trim()) return input.plan;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' || !/plan/i.test(key) || !/\.md$/i.test(value)) continue;
    try {
      return fs.readFileSync(value, 'utf8').slice(0, 200_000);
    } catch {
      /* try the next field */
    }
  }
  return '';
}

/** Flatten a tool_result content payload into display text. */
function renderToolResult(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'image') return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

module.exports = { Conversation, subagentModelFor, tierOf, defaultModelOf, UNUSED_TOOLS };
