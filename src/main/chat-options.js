'use strict';
/**
 * How a chat's query is set up: the environment limits, the tool list, the
 * text added to the system prompt, and the hooks Claude Code calls back.
 *
 * Most of this exists to keep tokens down. Every request re-sends the tool
 * definitions, the system prompt and the whole history, so an unused tool,
 * a huge MCP reply or a late compaction costs again on every round trip.
 * Kept apart from the Conversation so each limit sits next to its reason.
 */

const path = require('node:path');
const { replyBudget, capReply, DEFAULT_WINDOW } = require('./reply-cap');
const toolStore = require('./tool-store');
const procs = require('./procs');
const { claudeBinary } = require('./cli-binary');
const { pickTier } = require('./subagent-tier');
const { readJson } = require('./json-file');
const subChats = require('./sub-chats');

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

/** The CLI drops an unanswered mode-mismatch hold after this long when no host shows them. */
const DEFAULT_HOLD_MS = 5 * 60_000;

/** A provider folder's settings.json, or {} when it is missing or unreadable. */
const readSettings = (configDir) => readJson(path.join(configDir, 'settings.json'), null) || {};

/** The model a chat runs when the picker is on Default: the provider's, else settings.json's. */
function defaultModelOf(env, userSettings) {
  return env.ANTHROPIC_MODEL || userSettings.model || undefined;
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

/** Set the chat's limits in the CLI's environment (changes `env`). */
function applyChatEnv(env, { compactAt, subagentModel }) {
  // Compact well before a 1M window fills: every turn re-sends the whole history.
  if (compactAt >= MIN_COMPACT_WINDOW) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.round(compactAt));
  env.MAX_MCP_OUTPUT_TOKENS = String(MCP_HANDOFF_TOKENS);
  env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = String(FILE_READ_MAX_TOKENS);
  if (subagentModel) env.CLAUDE_CODE_SUBAGENT_MODEL = subagentModel;
}

/** Last resort when compression throws: the reply as text, cut to the budget. */
function hardCut(response, budgetTokens) {
  const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
  const limit = budgetTokens * 2;
  if (text.length <= limit) return null;
  return `${text.slice(0, limit)}\n\n[Reply cut to ${limit.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters.]`;
}

/**
 * PostToolUse hook: compress a big MCP reply by kind. A lossy cut keeps the
 * full reply in a local file the shortened one points to.
 */
function capMcpReply(input, chat, emit) {
  const save = (text) => toolStore.save(toolStore.root(), text, { tool: input?.tool_name });
  // Room is counted to where this chat compacts, not to the end of a 1M window.
  // A subagent has a context of its own, so the chat's fullness says nothing about it.
  const window = chat.compactAt ? Math.min(chat.context.window, chat.compactAt) : chat.context.window;
  const budget = input?.agent_id ? replyBudget({ window: DEFAULT_WINDOW, used: 0 }) : replyBudget({ window, used: chat.context.used });
  let capped;
  try {
    capped = capReply(input?.tool_response, budget, save);
  } catch (err) {
    // Claude Code no longer caps these replies itself, so a failure here
    // must still cut, never pass the raw reply through.
    capped = hardCut(input?.tool_response, budget);
    emit({ kind: 'stderr', text: `Reply compression failed, cut instead: ${err?.message || String(err)}` });
  }
  if (!capped) return { continue: true };
  emit({ kind: 'notice', level: 'info', text: `Compressed a large ${input.tool_name} reply to save context.` });
  return { continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: capped } };
}

/**
 * PreToolUse on the Agent tool. Subagents run in the background by default,
 * so Claude ended its turn with an answer before their findings came back,
 * and each one woke the chat again as it finished. Made to wait, several
 * started together still run side by side and the answer comes after all.
 * Under 'auto' it also names the model the task needs.
 */
function pickSubagentModel(input, chat, emit) {
  const tool = input?.tool_input || {};
  const updated = { ...tool };
  if (chat.subagentsWait && tool.run_in_background !== false) updated.run_in_background = false;
  const pick = chat.subagentModel === 'auto' ? pickTier(tool, chat.model || chat.chatModel) : null;
  if (pick) {
    updated.model = pick.tier;
    emit({ kind: 'notice', level: 'info', text: `Subagent "${tool.description || 'task'}" runs on ${pick.tier[0].toUpperCase()}${pick.tier.slice(1)}: ${pick.why}.` });
  }
  if (updated.run_in_background === tool.run_in_background && updated.model === tool.model) return { continue: true };
  return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updated } };
}

/**
 * The query's hooks. `chat` is read at each call, since its context reading
 * and model change as it runs; `emit` sends the hooks' notices to the chat.
 */
function chatHooks(chat, emit) {
  return {
    PostToolUse: [{ matcher: '^mcp__', hooks: [async (input) => capMcpReply(input, chat, emit)] }],
    PreToolUse: [{ matcher: '^(Task|Agent)$', hooks: [async (input) => pickSubagentModel(input, chat, emit)] }],
    SubagentStart: [{
      hooks: [async () => ({
        continue: true,
        hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: SUBAGENT_BRIEF },
      })],
    }],
  };
}

/**
 * The query's options, from the chat's choices (`chat`, a Conversation), the
 * provider's setup (env, extraArgs, settings, mcpServers, plugins) and the
 * chat's callbacks (emit, canUseTool, onElicitation, onSpawn, onStderr).
 */
function queryOptions(chat, { env, extraArgs, settings, mcpServers, plugins }, { emit, canUseTool, onElicitation, onSpawn, onStderr }) {
  // Tell the SDK where the binary really is. Left to itself it resolves the
  // copy inside app.asar, which cannot be executed — `spawn ENOTDIR`.
  const executable = claudeBinary();
  if (!executable) {
    emit({
      kind: 'notice',
      level: 'warn',
      text: 'Could not find the Claude Code binary that ships with the SDK; letting the SDK look for it.',
    });
  }
  return {
    cwd: chat.cwd,
    env,
    extraArgs,
    // Where full copies of compressed replies go, so reading one back needs no permission card.
    additionalDirectories: [toolStore.ensureDir(toolStore.root())],
    // One settings object: the SDK's `settings` option replaces a --settings flag.
    settings: { ...settings, bashOutputMaxChars: BASH_OUTPUT_MAX_CHARS },
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    resume: chat.resume,
    permissionMode: chat.permissionMode,
    // Lets the picker's "Bypass" work mid-chat. Without it Claude Code
    // refuses the switch; nothing is bypassed unless that mode is chosen.
    allowDangerouslySkipPermissions: true,
    // Left unset, the CLI's own settings decide; set, the chat's picker does.
    ...(chat.model ? { model: chat.model } : {}),
    ...(chat.effort ? { effort: chat.effort } : {}),
    includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: CHAT_STYLE + SUBAGENT_POLICY[chat.subagentUse] + subChats.GUIDANCE },
    // A provider's own folder gets your MCP servers and plugins from ~/.claude here (see setup-sync.js).
    mcpServers,
    ...(plugins?.length ? { plugins } : {}),
    disallowedTools: [
      ...(chat.advancedTools ? [] : UNUSED_TOOLS.filter((t) => !chat.allowTools.includes(t))),
      ...(chat.subagentUse === 'off' ? ['Agent', 'Task'] : []),
    ],
    // Back up each file before Claude changes it, so a rewind can put
    // files back the way they were at any of your messages.
    enableFileCheckpointing: true,
    // Match the CLI: load user/project/local settings, CLAUDE.md, plugins, skills.
    settingSources: ['user', 'project', 'local'],
    canUseTool,
    // An MCP server asking for sign-in (a URL) or details (a form); without
    // this the SDK declines every such request by itself.
    onElicitation,
    hooks: chatHooks(chat, emit),
    // Started in its own process group, so stopping the chat also stops
    // the MCP servers and commands it started.
    spawnClaudeCodeProcess: (opts) => procs.spawnTracked(opts, { onSpawn, onStderr }),
  };
}

/** The subagent settings a chat may have; anything else falls back to 'needed'. */
const SUBAGENT_USES = Object.keys(SUBAGENT_POLICY);

module.exports = {
  SUBAGENT_USES,
  UNUSED_TOOLS,
  DEFAULT_HOLD_MS,
  readSettings,
  defaultModelOf,
  dialogExpiryMs,
  applyChatEnv,
  queryOptions,
};
