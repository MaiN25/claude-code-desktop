'use strict';
/**
 * One reading of Claude Code's SDK messages, for live chats and replayed ones.
 *
 * `runner.js` turns the live stream into UI events, and `sessions.js` turns
 * stored transcripts into turns. Each used to parse message blocks in its own
 * copy, and the copies drifted: replay dropped the images in tool results and
 * showed another session's message as your own words. Both now read blocks
 * through the helpers here.
 *
 * `translate(message, ctx)` is pure: what it needs from the Conversation comes
 * in `ctx`, and what the Conversation should change comes back in `updates`.
 */

const { blocksOf, toolResultText } = require('./transcript-io');
const { parseTaskNotification } = require('./task-notes');
const { explainFailure, resultErrorText, retryNoticeText } = require('./failures');
const subChats = require('./sub-chats');

/** The usage-window fields the status bar needs from an SDK rate-limit event. */
function rateLimitOf(info = {}) {
  return {
    status: info.status || 'allowed',
    type: info.rateLimitType || null,
    utilization: typeof info.utilization === 'number' ? info.utilization : null,
    resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt : null,
    usingOverage: Boolean(info.isUsingOverage || info.overageInUse),
    overageStatus: info.overageStatus || null,
    overageResetsAt: typeof info.overageResetsAt === 'number' ? info.overageResetsAt : null,
  };
}

const PEER_ENVELOPE = /<cross-session-message\b[^>]*>([\s\S]*?)<\/cross-session-message>/;

/**
 * A message another session sent this chat, as the UI event that shows it, or
 * null for anything else. A subagent's hand-back is also a peer message, but
 * carries senderTaskId and arrives as a task result instead. The stored text
 * puts a line of the CLI's own before the envelope; only the envelope's words count.
 */
function peerMessageOf(message) {
  const origin = message?.origin;
  if (message?.type !== 'user' || origin?.kind !== 'peer' || origin.senderTaskId) return null;
  let text = typeof origin.body === 'string' ? origin.body : '';
  if (!text) {
    const joined = blocksOf(message.message?.content)
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    text = (PEER_ENVELOPE.exec(joined)?.[1] ?? joined).trim();
  }
  return {
    kind: 'peer-message',
    text,
    name: origin.name || null,
    fromSession: origin.fromSession || null,
    lane: message.parent_tool_use_id ?? null,
  };
}

const HOLD_ENVELOPE = /^\s*<cross-session-message\b([^>]*)>\n?([\s\S]*?)\n?<\/cross-session-message>\s*$/;
const attrOf = (attrs, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1] || null;

/**
 * A `peer_message_hold` frame as a UI event, or null for anything else.
 * Claude Code holds a message another session sent when the two sessions'
 * permission classes differ (or a setting says so) and waits for a person.
 * 'held' becomes `peer-hold` (sent again for the same holdId when the cause
 * changes); 'released' and 'dropped' become `peer-hold-settled`. The frame
 * carries no deadline: `expiryMs` (from dialogExpiryMs, or DEFAULT_HOLD_MS when
 * the host did not set_peer_delivery) gives one for mode-mismatch holds only.
 * The preview is the sender's untrusted words: display text, never markup.
 */
function peerHoldOf(message, { expiryMs = null, now = Date.now() } = {}) {
  if (message?.type !== 'system' || message.subtype !== 'peer_message_hold' || !message.hold_id) return null;
  const holdId = String(message.hold_id);
  if (message.state === 'released') return { kind: 'peer-hold-settled', holdId, outcome: 'delivered' };
  if (message.state === 'dropped') return { kind: 'peer-hold-settled', holdId, outcome: String(message.outcome || 'dropped') };
  if (message.state !== 'held') return null;
  const raw = typeof message.preview?.text === 'string' ? message.preview.text : '';
  const envelope = HOLD_ENVELOPE.exec(raw);
  const attrs = envelope?.[1] || '';
  const since = Date.parse(message.written_at) || now;
  return {
    kind: 'peer-hold',
    holdId,
    name: message.from_name || attrOf(attrs, 'from-name') || null,
    from: message.from || null,
    fromSession: attrOf(attrs, 'from-session'),
    // Absent until the host calls set_peer_delivery({ shows_held_messages: true }).
    preview: envelope ? envelope[2] : raw || null,
    previewCut: message.preview ? message.preview.is_whole === false : false,
    otherBlocks: Number(message.preview?.other_blocks) || 0,
    canDeliver: message.can_deliver !== false,
    cause: message.cause || null,
    expiresAt: message.cause === 'mode-mismatch' && expiryMs ? since + expiryMs : null,
    lane: message.parent_tool_use_id ?? null,
  };
}

/** Commands as the / list shows them, without those that need a terminal (/exit, /statusline…). */
function usableCommands(list, terminal = new Set()) {
  return (list || [])
    .filter((c) => c && typeof c.name === 'string' && !terminal.has(c.name))
    .map((c) => ({
      name: c.name,
      description: c.description || '',
      argumentHint: c.argumentHint || '',
      aliases: Array.isArray(c.aliases) ? c.aliases : [],
      builtin: Boolean(c.builtin),
    }));
}

/** An assistant message's text, thinking and tool calls, as events in block order. */
function assistantBlockEvents(content, { lane = null, uuid = null } = {}) {
  const events = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text') events.push({ kind: 'assistant-text', text: block.text, lane, uuid });
    else if (block?.type === 'thinking') events.push({ kind: 'assistant-thinking', text: block.thinking, lane });
    else if (block?.type === 'tool_use') events.push({ kind: 'tool-use', toolId: block.id, name: block.name, input: block.input, lane });
  }
  return events;
}

/**
 * A user-role message's tool results and finished-task notes, as events in
 * block order. An image in a tool result shows as "[image]". Other text is
 * the person's own (live, the renderer shows it as sent) or the CLI's.
 */
function userBlockEvents(content, { lane = null } = {}) {
  const events = [];
  for (const block of blocksOf(content)) {
    if (block?.type === 'text') {
      const note = parseTaskNotification(block.text);
      if (note && (note.toolId || note.summary)) events.push({ kind: 'task-result', ...note });
    } else if (block?.type === 'tool_result') {
      events.push({
        kind: 'tool-result',
        toolId: block.tool_use_id,
        isError: Boolean(block.is_error),
        text: toolResultText(block.content, { images: true }),
        lane,
      });
    }
  }
  return events;
}

/** True when a user-role message carries a task notification, so it is no message of yours. */
const hasTaskNotification = (content) =>
  blocksOf(content).some((b) => b?.type === 'text' && parseTaskNotification(b.text));

/** A map's own handler for a key: a type named `constructor` is not Object's. */
const handlerOf = (map, key) => (typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null);

/**
 * A finished compaction as the live card's event. The stream spells its
 * metadata in snake_case; the transcript file stores it as `compactMetadata`
 * in camelCase, so both are read.
 */
function compactDoneEvent(meta) {
  const m = meta || {};
  return {
    kind: 'compact',
    state: 'done',
    trigger: m.trigger || null,
    preTokens: m.pre_tokens ?? m.preTokens ?? null,
    postTokens: m.post_tokens ?? m.postTokens ?? null,
    durationMs: m.duration_ms ?? m.durationMs ?? null,
  };
}

/** A failed API call's explanation as a notice event, or null for a code with none. */
function failureNotice(error) {
  const text = error ? explainFailure(error) : null;
  return text ? { kind: 'notice', level: error === 'max_output_tokens' ? 'warn' : 'error', text } : null;
}

const STORED_OUTPUT = /<local-command-(?:stdout|stderr)\b[^>]*>([\s\S]*?)<\/local-command-(?:stdout|stderr)\b[^>]*>/g;

/**
 * The live events a stored `system` transcript entry stands for. The stream's
 * `local_command_output` is stored as subtype `local_command`, its text
 * wrapped in <local-command-stdout>; an entry holding only the command line
 * (<command-name>…) printed nothing and gives nothing.
 */
function storedSystemEvents(entry) {
  if (entry?.type !== 'system') return [];
  if (entry.subtype === 'compact_boundary') return [compactDoneEvent(entry.compactMetadata || entry.compact_metadata)];
  if (entry.subtype === 'local_command' && typeof entry.content === 'string') {
    const text = [...entry.content.matchAll(STORED_OUTPUT)].map((m) => m[1].trim()).filter(Boolean).join('\n');
    return text ? [{ kind: 'command-output', text }] : [];
  }
  return [];
}

/** Handlers for `system` messages by subtype: (message, ctx, lane) -> { events, updates }. */
const SYSTEM = {
  init: (m) => ({
    events: [{
      kind: 'init',
      sessionId: m.session_id,
      model: m.model,
      cwd: m.cwd,
      toolCount: (m.tools || []).length,
      slashCommands: m.slash_commands || [],
      mcpServers: (m.mcp_servers || []).filter((s) => s.name !== subChats.SERVER).map((s) => ({
        name: s.name,
        status: s.status,
        source: s.source ?? null,
      })),
      skillCount: (m.skills || []).length,
      plugins: (m.plugins || []).map((p) => p.name),
      version: m.claude_code_version,
    }],
    updates: { sessionId: m.session_id, terminalCommands: new Set(m.terminal_slash_commands || []) },
  }),

  // Compaction, asked for or automatic: started, then how it ended.
  status: (m) => {
    if (m.status === 'compacting') return { events: [{ kind: 'compact', state: 'running' }] };
    if (m.compact_result === 'failed') return { events: [{ kind: 'compact', state: 'failed', error: m.compact_error || null }] };
    return {};
  },

  // A failed API call Claude Code will retry: one line, updated in place per
  // attempt, so a slow retry does not look like a hang.
  api_retry: (m) => ({ events: [{ kind: 'notice', level: 'warn', key: 'api-retry', text: retryNoticeText(m) }] }),

  compact_boundary: (m) => ({ events: [compactDoneEvent(m.compact_metadata)] }),

  // What a slash command Claude Code runs itself printed (no model turn).
  local_command_output: (m, ctx, lane) => ({ events: [{ kind: 'command-output', text: String(m.content || ''), lane }] }),

  commands_changed: (m, ctx) => ({ events: [{ kind: 'commands', commands: usableCommands(m.commands, ctx.terminalCommands) }] }),

  background_tasks_changed: (m) => ({
    events: [{
      kind: 'background-tasks',
      tasks: (m.tasks || []).map((t) => ({
        taskId: t.task_id,
        taskType: t.task_type,
        subagentType: t.subagent_type ?? null,
        description: t.description,
      })),
    }],
    updates: { backgroundTasks: (m.tasks || []).length },
  }),

  // Another session's message, parked until a person delivers or denies it.
  peer_message_hold: (m, ctx) => {
    const hold = peerHoldOf(m, { expiryMs: ctx.holdExpiryMs });
    return { events: hold ? [hold] : [] };
  },

  // Announces a subagent before its frames arrive, with what labels the subsession.
  task_started: (m) => ({
    events: [{
      kind: 'task-started',
      taskId: m.task_id,
      toolId: m.tool_use_id ?? null,
      parentTaskId: m.parent_task_id ?? null,
      description: m.description,
      subagentType: m.subagent_type ?? null,
      taskType: m.task_type ?? null,
      spawnDepth: m.spawn_depth ?? null,
    }],
  }),
};

/** Handlers by message type: (message, ctx, lane) -> { events, updates }. */
const BY_TYPE = {
  system: (m, ctx, lane) => handlerOf(SYSTEM, m.subtype)?.(m, ctx, lane) || {},

  stream_event: (m, ctx, lane) => {
    const delta = m.event?.type === 'content_block_delta' ? m.event.delta : null;
    if (delta?.type === 'text_delta') return { events: [{ kind: 'delta', channel: 'text', text: delta.text, lane }] };
    if (delta?.type === 'thinking_delta') return { events: [{ kind: 'delta', channel: 'thinking', text: delta.thinking, lane }] };
    return {};
  },

  assistant: (m, ctx, lane) => {
    const updates = {};
    // Keep the reading the MCP reply cap sizes against current mid-turn,
    // not only at the start: many tool calls can run in one turn.
    const u = lane === null ? m.message?.usage : null;
    if (u && typeof u.input_tokens === 'number') {
      const used = u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      if (used > 0) updates.contextUsed = used;
    }
    const events = assistantBlockEvents(m.message?.content, { lane, uuid: m.uuid || null });
    // A failed API call: the message's text is Claude Code's own wording;
    // this adds what it means and what to do.
    const failure = lane === null ? failureNotice(m.error) : null;
    if (failure) events.push(failure);
    return { events, updates };
  },

  user: (m, ctx, lane) => {
    // Another session's message starts a turn of its own in the CLI.
    const peer = peerMessageOf(m);
    if (peer) {
      return ctx.busy
        ? { events: [peer] }
        : { events: [{ kind: 'turn-start' }, peer], updates: { busy: true } };
    }
    // Tool results arrive as user-role messages.
    return { events: userBlockEvents(m.message?.content, { lane }) };
  },

  result: (m, ctx) => ({
    events: [{
      kind: 'turn-end',
      subtype: m.subtype,
      // Spent since this chat was opened here; lifetime is the chat's whole total.
      costUsd: Math.max(0, (m.total_cost_usd || 0) - (ctx.costBase || 0)),
      lifetimeCostUsd: m.total_cost_usd,
      durationMs: m.duration_ms,
      usage: m.usage,
      isError: m.is_error,
      // Error results carry errors[] and, for a refused start, a reason.
      text: resultErrorText(m),
    }],
    updates: { busy: false },
  }),

  // Only a subscription login reports these: how much of a usage window is
  // used, and when it resets, for the status bar.
  rate_limit_event: (m) => ({ events: [{ kind: 'rate-limit', limit: rateLimitOf(m.rate_limit_info) }] }),

  // What became of a message sent while Claude worked: queued, then started
  // (usually read mid-reply, at Claude's next step), completed or cancelled.
  command_lifecycle: (m) => ({ events: [{ kind: 'command-state', uuid: m.command_uuid, state: m.state }] }),
};

/**
 * One SDK message as UI events, and the Conversation state it changes.
 * @param {object} message  an SDK message
 * @param {{ busy?: boolean, terminalCommands?: Set<string>, holdExpiryMs?: number|null, costBase?: number }} [ctx]
 * @returns {{ events: object[], updates: { sessionId?: string, terminalCommands?: Set<string>, busy?: boolean, backgroundTasks?: number, contextUsed?: number } }}
 */
function translate(message, ctx = {}) {
  // Which lane a frame belongs to: null is the main thread, anything else is
  // the tool_use id of the Task call whose subagent produced it. Without this
  // every subagent's text and tool calls land in the main transcript.
  const lane = message?.parent_tool_use_id ?? null;
  const { events = [], updates = {} } = handlerOf(BY_TYPE, message?.type)?.(message, ctx, lane) || {};
  return { events, updates };
}

module.exports = {
  translate,
  assistantBlockEvents,
  userBlockEvents,
  hasTaskNotification,
  usableCommands,
  rateLimitOf,
  peerMessageOf,
  peerHoldOf,
  compactDoneEvent,
  failureNotice,
  storedSystemEvents,
};
