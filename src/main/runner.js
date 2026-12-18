'use strict';
/**
 * Conversation runner: one long-lived Claude Code query per chat.
 *
 * Each Conversation keeps a streaming input queue open, which is what lets a
 * single query serve many turns and makes `canUseTool` available for the
 * in-chat permission cards.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveProfile } = require('./profiles');
const { claudeBinary } = require('./cli-binary');
const { replyBudget, capReply, DEFAULT_WINDOW } = require('./reply-cap');
const procs = require('./procs');
const toolStore = require('./tool-store');
const { savedCostTotal } = require('./spend-records');
const { pickTier, subagentModelFor } = require('./subagent-tier');
const subChats = require('./sub-chats');
const { loadSdk } = require('./sdk');
const { readJson } = require('./json-file');
const { translate, usableCommands } = require('./messages');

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
 * most of the "System tools", re-read on every round trip. The advancedTools
 * pref brings them back. ListAgents and SendMessage stay on: chats use them
 * to message other sessions.
 */
const UNUSED_TOOLS = [
  'Artifact', 'ArtifactComments', 'ArtifactData', 'DesignSync', 'Workflow', 'ScheduleWakeup',
  'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'PushNotification', 'PublishPlugin',
  'ShareOnboardingGuide', 'ReportFindings', 'McpTaskCheck',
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

/** A provider folder's settings.json, or {} when it is missing or unreadable. */
const readSettings = (configDir) => readJson(path.join(configDir, 'settings.json'), null) || {};

/** The model a chat runs when the picker is on Default: the provider's, else settings.json's. */
function defaultModelOf(env, userSettings) {
  return env.ANTHROPIC_MODEL || userSettings.model || undefined;
}

/** An error as text. */
const errText = (err) => err?.message || String(err);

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

const textOr = (v, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : null);

/**
 * Who a chat is signed in as, for the info panel: the account's own email,
 * organization and plan, and the API backend. Token and key sources stay here.
 */
function accountOf(info) {
  if (!info || typeof info !== 'object') return null;
  return {
    email: textOr(info.email),
    organization: textOr(info.organization),
    plan: textOr(info.subscriptionType, 60),
    provider: textOr(info.apiProvider, 40),
  };
}

/** The plan usage windows in a `/usage` answer, in the order the panel lists them. */
const PLAN_WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps'];

/**
 * A `/usage` answer cut to what the panel shows: each plan window's use
 * (0-100) and reset time (ISO), or `available: false` off a subscription.
 * Session cost and the transcript scan are left out.
 */
function planUsageOf(response) {
  if (!response || typeof response !== 'object') return null;
  const limits = response.rate_limits && typeof response.rate_limits === 'object' ? response.rate_limits : null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const windowOf = (type, w, name = null) => ({
    type,
    name,
    utilization: num(w.utilization_precise) ?? num(w.utilization),
    resetsAt: textOr(w.resets_at, 40),
  });
  const windows = [];
  if (limits) {
    for (const type of PLAN_WINDOWS) {
      const w = limits[type];
      if (w && typeof w === 'object' && num(w.utilization) != null) windows.push(windowOf(type, w));
    }
    for (const w of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
      const name = textOr(w?.display_name, 60);
      if (name && num(w.utilization) != null) windows.push(windowOf(`model:${name}`, w, name));
    }
  }
  return {
    available: Boolean(response.rate_limits_available && limits),
    plan: textOr(response.subscription_type, 60),
    windows,
  };
}

/**
 * How long Claude Code keeps a held peer message before dropping it, in ms,
 * or null for no deadline. CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS wins over the
 * `dialogExpiry` setting ('60s' | '5m' | '10m' | 'never'). Undefined when
 * neither says, so the caller applies the CLI's default.
 */
function dialogExpiryMs(envValue, setting) {
  const ms = Number(envValue);
  if (envValue !== undefined && envValue !== '' && Number.isFinite(ms)) return ms > 0 ? ms : null;
  if (setting === 'never') return null;
  const m = /^(\d+)(s|m)$/.exec(String(setting || ''));
  return m ? Number(m[1]) * (m[2] === 'm' ? 60_000 : 1000) : undefined;
}

/** The CLI drops an unanswered mode-mismatch hold after this long when no host shows them. */
const DEFAULT_HOLD_MS = 5 * 60_000;

/** A URL without its credentials, query or fragment, where tokens tend to sit. */
function bareUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '';
  }
}

/** What the connector popup may show of a server's status: nothing that can hold a secret. */
function connectorOf(s) {
  const config = s.config || {};
  const type = config.type || (config.command ? 'stdio' : config.url ? 'http' : null);
  return {
    name: s.name,
    status: s.status,
    error: typeof s.error === 'string' ? s.error.slice(0, 2000) : null,
    source: s.source ?? null,
    scope: s.scope ?? null,
    version: s.serverInfo?.version || null,
    serverName: s.serverInfo?.name || null,
    toolCount: Array.isArray(s.tools) ? s.tools.length : null,
    type,
    address: config.url ? bareUrl(config.url) : config.command ? require('node:path').basename(String(config.command)) : null,
  };
}

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/** A link the app may open for a connector's sign-in: http(s) only, else null. */
function webUrlOf(url) {
  if (typeof url !== 'string' || url.length > 8000) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * What the app does with an mcp_authenticate reply: { ok, url } to open in
 * the browser (url null when no sign-in is needed), or { ok: false, error }.
 * The reply's state and port stay here. A callback the CLI does not catch on
 * localhost would need the app to relay it, which it does not do.
 */
function mcpAuthOf(reply) {
  if (!reply || typeof reply !== 'object') return { ok: false, error: 'The sign-in did not start.' };
  if (reply.requiresUserAction === false) return { ok: true, url: null };
  if (reply.callbackExpected && reply.redirectScheme && reply.redirectScheme !== 'localhost') {
    return { ok: false, error: 'This connector signs in through a callback the app cannot receive.' };
  }
  const url = webUrlOf(reply.authUrl);
  return url ? { ok: true, url } : { ok: false, error: 'The connector sent no web sign-in page.' };
}

/**
 * The fields an MCP form elicitation asks for, from its JSON schema: top-level
 * text, number, integer, yes/no and string-choice fields. Null when the schema
 * asks for anything else (arrays, objects), which the card cannot draw.
 */
function elicitationFieldsOf(schema) {
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!props) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === 'string') : []);
  const fields = [];
  for (const name of Object.keys(props).slice(0, 50)) {
    const p = props[name];
    if (!p || typeof p !== 'object') return null;
    const field = { name: name.slice(0, 200), title: clip(p.title, 200) || name.slice(0, 200), description: clip(p.description, 1000), required: required.has(name) };
    const choices = Array.isArray(p.enum)
      ? p.enum.map((v, i) => ({ value: v, label: Array.isArray(p.enumNames) ? p.enumNames[i] : v }))
      : Array.isArray(p.oneOf) ? p.oneOf.map((o) => ({ value: o?.const, label: o?.title ?? o?.const })) : null;
    if (choices) {
      if (p.type && p.type !== 'string') return null;
      field.type = 'enum';
      field.options = choices.filter((c) => typeof c.value === 'string').slice(0, 100)
        .map((c) => ({ value: c.value.slice(0, 500), label: clip(typeof c.label === 'string' ? c.label : c.value, 200) }));
    } else if (['string', 'number', 'integer', 'boolean'].includes(p.type)) {
      field.type = p.type;
    } else {
      return null;
    }
    if (['string', 'number', 'boolean'].includes(typeof p.default)) field.default = typeof p.default === 'string' ? p.default.slice(0, 2000) : p.default;
    fields.push(field);
  }
  return fields;
}

/**
 * What the elicitation card shows. The server's words are untrusted text;
 * a URL that is not http(s) is dropped, so the card cannot open it.
 */
function elicitationOf(request = {}) {
  const mode = request.mode === 'url' ? 'url' : 'form';
  return {
    server: clip(request.serverName, 200),
    mode,
    message: clip(request.message, 4000),
    title: clip(request.title, 200) || null,
    url: mode === 'url' ? webUrlOf(request.url) : null,
    fields: mode === 'form' ? elicitationFieldsOf(request.requestedSchema) : null,
  };
}

/**
 * A form answer checked against the fields that were asked: each value of the
 * right type, choices among the options, required ones present, nothing else.
 * Returns { content } or { error }.
 */
function elicitationContentOf(fields, content) {
  if (!Array.isArray(fields)) return { error: 'This form cannot be answered here.' };
  const given = content && typeof content === 'object' ? content : {};
  const out = {};
  for (const f of fields) {
    let v = Object.hasOwn(given, f.name) ? given[f.name] : undefined;
    if (v === '' || v === null) v = undefined;
    if (v === undefined) {
      if (f.required) return { error: `${f.title} is required.` };
      continue;
    }
    if (f.type === 'boolean') {
      if (typeof v !== 'boolean') return { error: `${f.title} must be yes or no.` };
    } else if (f.type === 'number' || f.type === 'integer') {
      v = typeof v === 'string' ? Number(v.trim()) : v;
      if (typeof v !== 'number' || !Number.isFinite(v) || (f.type === 'integer' && !Number.isInteger(v))) {
        return { error: `${f.title} must be ${f.type === 'integer' ? 'a whole number' : 'a number'}.` };
      }
    } else if (f.type === 'enum') {
      if (!f.options.some((o) => o.value === v)) return { error: `${f.title}: pick one of the choices.` };
    } else {
      if (typeof v !== 'string') return { error: `${f.title} must be text.` };
      v = v.slice(0, 10_000);
    }
    out[f.name] = v;
  }
  return { content: out };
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
    this.pendingElicitations = new Map();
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
      this.#emit({ kind: 'stderr', text: `Reply compression failed, cut instead: ${errText(err)}` });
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
    const { env, extraArgs, settings, mcpServers, plugins, warnings, profile } = resolveProfile(this.profileId, { cwd: this.cwd });
    for (const text of warnings) this.#emit({ kind: 'notice', level: 'warn', text });

    // Compact well before a 1M window fills: every turn re-sends the whole history.
    if (this.compactAt >= MIN_COMPACT_WINDOW) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.round(this.compactAt));
    env.MAX_MCP_OUTPUT_TOKENS = String(MCP_HANDOFF_TOKENS);
    env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = String(FILE_READ_MAX_TOKENS);
    const userSettings = readSettings(profile.configDir);
    const chatModel = this.model || defaultModelOf(env, userSettings);
    this.chatModel = chatModel;
    const subModel = subagentModelFor(this.profileId, chatModel, this.subagentModel);
    if (subModel) env.CLAUDE_CODE_SUBAGENT_MODEL = subModel;

    const sdkModule = await loadSdk();
    const { query } = sdkModule;
    const { z } = await import('zod');
    // What the chat had already cost: Claude Code's totals continue from it.
    this.costBase = this.resume ? await savedCostTotal(this.profileId, this.resume) : 0;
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
        // A provider's own folder gets your MCP servers and plugins from ~/.claude here (see setup-sync.js).
        mcpServers: { ...mcpServers, [subChats.SERVER]: subChats.buildServer(sdkModule, z, this.proposals) },
        ...(plugins?.length ? { plugins } : {}),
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
        // An MCP server asking for sign-in (a URL) or details (a form); without
        // this the SDK declines every such request by itself.
        onElicitation: (request, opts) => this.askElicitation(request, opts),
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
        // Started in its own process group, so stopping the chat also stops
        // the MCP servers and commands it started. The SDK reads its `stderr`
        // option only for a process it spawns itself, so stderr comes from here.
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

    // Held peer messages: the CLI's default deadline until it hears a person
    // can answer them; then none, unless a setting or the env sets one.
    const expiry = dialogExpiryMs(env.CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS, settings?.dialogExpiry ?? userSettings.dialogExpiry);
    this.holdExpiryMs = expiry === undefined ? DEFAULT_HOLD_MS : expiry;
    this.#enablePeerDelivery().then((on) => {
      if (on && expiry === undefined) this.holdExpiryMs = null;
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

  /**
   * Tell Claude Code a person here answers held peer messages, so held frames
   * carry a preview and a mode-mismatch hold waits for an answer instead of
   * expiring. An internal SDK call, not in its types: absent on older SDKs.
   */
  #enablePeerDelivery() {
    return this.#call(async (q) => (await q.setPeerDelivery({ shows_held_messages: true }), true), false);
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
    try {
      const res = await this.query.decideHeldPeerMessage({ hold_id: holdId, decision: decision === 'deliver' ? 'deliver' : 'drop' });
      return { ok: true, outcome: res?.outcome || null };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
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

  /** Start a turn with a message from the person (`origin` stamps it as keyboard input). */
  #pushUser(content, uuid) {
    this.busy = true;
    this.#push({
      type: 'user',
      ...(uuid ? { uuid } : {}),
      message: { role: 'user', content },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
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

  /**
   * An MCP server asks for input: a sign-in page to open (url) or a few
   * fields (form). The card answers through respondToElicitation(); a stop,
   * a close or the CLI withdrawing it cancels. The SDK's onElicitation;
   * public so tests can call it the same way.
   */
  askElicitation(request, { signal } = {}) {
    if (signal?.aborted) return Promise.resolve({ action: 'cancel' });
    const shown = elicitationOf(request);
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const settle = (result) => {
        if (!this.pendingElicitations.has(requestId)) return;
        this.pendingElicitations.delete(requestId);
        resolve(result);
      };
      this.pendingElicitations.set(requestId, { settle, mode: shown.mode, fields: shown.fields });
      signal?.addEventListener('abort', () => {
        if (!this.pendingElicitations.has(requestId)) return;
        settle({ action: 'cancel' });
        this.#emit({ kind: 'mcp-elicitation-settled', requestId, text: 'No longer waiting: the connector withdrew it.' });
      });
      this.#emit({ kind: 'mcp-elicitation', requestId, ...shown });
    });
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
    try {
      await this.query.stopTask(taskId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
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
    try {
      await this.query.reconnectMcpServer(name);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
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

  /**
   * Compaction runs as a slash command on the normal input channel. The
   * instructions steer the summary: keep what the next turns need, drop what
   * can be fetched again. The user's own `/compact <instructions>` are added
   * after them.
   * @param {string} [instructions]
   */
  compact(instructions) {
    if (this.disposed) return false;
    let steer = 'Keep: the current goal, decisions made and why, open tasks, file paths and names touched, '
      + 'unresolved errors. Condense: finished work to one line each. Drop: raw tool output, file contents '
      + 'and logs that can be read again.';
    const extra = typeof instructions === 'string' ? instructions.trim().slice(0, 2000) : '';
    if (extra) steer += ` Also: ${extra}`;
    this.#pushUser([{ type: 'text', text: `/compact ${steer}` }]);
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
    return this.#call(async (q) => ((await q.supportedModels()) || []).map((m) => ({
      value: m.value,
      label: m.displayName || m.value,
      resolved: m.resolvedModel || '',
      description: m.description || '',
      efforts: m.supportsEffort ? m.supportedEffortLevels || [] : [],
    })), []);
  }

  /** Returns { ok, error }: a refused mode must be reported, not silently kept in the picker. */
  async setPermissionMode(mode) {
    try {
      await this.query?.setPermissionMode(mode);
      this.permissionMode = mode;
      this.#settleCoveredBy(mode);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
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

module.exports = {
  Conversation,
  defaultModelOf,
  readSettings,
  UNUSED_TOOLS,
  connectorOf,
  mcpAuthOf,
  elicitationOf,
  elicitationContentOf,
  accountOf,
  planUsageOf,
  dialogExpiryMs,
  DEFAULT_HOLD_MS,
};
