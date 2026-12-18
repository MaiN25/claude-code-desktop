'use strict';
/**
 * IPC for running chats: start one, send to it, answer its permission,
 * sub-chat and held-message cards, and change its mode, model and
 * connectors. Every chat is a `Conversation` (runner.js) in the shared
 * `conversations` map, by id.
 */

const os = require('node:os');
const { Conversation } = require('../runner');
const { loadPrefs, savePrefs, costPrefs } = require('../prefs');
const { MODES } = require('../permissions');
const chatNames = require('../chat-names');
const { handle, onConv: onConvIn, okOr, existingDir, strings, str, maybeStr, oneOf, NOT_RUNNING } = require('./common');

const DECISIONS = ['allow', 'allow-always', 'deny'];

function register({ conversations, send }) {
  const onConv = (channel, fn) => onConvIn(conversations, channel, fn);

  handle('conv:start', async ({ profileId, cwd, resume, permissionMode, model, effort, outputStyle, mcpOff, allowTools }) => {
    if (!str(profileId)) return { ok: false, error: 'No provider named.' };
    const mode = permissionMode ? oneOf(permissionMode, MODES) : 'default';
    if (!mode) return { ok: false, error: `Unknown permission mode "${String(permissionMode).slice(0, 40)}".` };
    const wanted = str(cwd, 4096) || os.homedir();
    const dir = existingDir(wanted);
    if (dir !== wanted) {
      send('conv:event', {
        kind: 'notice',
        level: 'warn',
        text: `This chat's folder no longer exists (${wanted}). Running in ${dir} instead.`,
      });
    }
    const conversation = new Conversation({
      profileId,
      cwd: dir,
      resume: str(resume) || undefined,
      permissionMode: mode,
      model: str(model) || undefined,
      effort: str(effort, 40) || undefined,
      outputStyle: str(outputStyle, 200) || undefined,
      ...costPrefs(loadPrefs()),
      mcpOff: strings(mcpOff),
      allowTools: strings(allowTools),
      emit: (event) => {
        send('conv:event', event);
        // After its first reply, the chat gets its one name (chat-names.js).
        chatNames.onChatEvent(conversation, event, { send });
      },
    });
    conversations.set(conversation.id, conversation);
    let info;
    try {
      info = await conversation.start();
    } catch (err) {
      // A chat that never started is not open: archive and worktree checks read this map.
      conversation.dispose();
      conversations.delete(conversation.id);
      throw err;
    }
    savePrefs({ lastProfile: profileId, lastCwd: dir });
    return { ok: true, ...info };
  });

  onConv('conv:send', (conversation, { text, attachments }) => ({ ok: true, uuid: conversation.send(text, strings(attachments)) }));

  onConv('conv:cancel-queued', async (conversation, { uuid }) => ({ ok: true, cancelled: await conversation.cancelQueued(str(uuid) || '') }));

  onConv('conv:permission', (conversation, { requestId, decision, message, updatedInput }) => {
    if (!oneOf(decision, DECISIONS)) return { ok: false, error: 'Allow, allow always or deny only.' };
    const input = updatedInput && typeof updatedInput === 'object' ? updatedInput : undefined;
    const why = typeof message === 'string' ? message.slice(0, 4000) : undefined;
    return okOr(conversation.respondToPermission(requestId, decision, why, input), 'That request is no longer waiting for an answer.');
  });

  // An MCP server's sign-in or form request; the chat checks the form's values.
  onConv('conv:elicitation', (conversation, { requestId, action, content }) => {
    if (!str(requestId)) return { ok: false, error: 'No request named.' };
    if (!oneOf(action, ['accept', 'decline', 'cancel'])) return { ok: false, error: 'Accept, decline or cancel only.' };
    if (content !== undefined && content !== null && (typeof content !== 'object' || Array.isArray(content))) {
      return { ok: false, error: 'Form answers must be an object.' };
    }
    return conversation.respondToElicitation(requestId, { action, content: content || undefined });
  });

  onConv('conv:sub-chat', (conversation, { requestId, choice, title }) =>
    okOr(
      conversation.respondToSubChat(str(requestId) || '', choice, str(title, 1000)),
      'That suggestion is no longer waiting for an answer.',
    ));

  // A message another session sent, held by Claude Code until a person answers.
  onConv('conv:peer-hold', (conversation, { holdId, decision }) => {
    if (!str(holdId)) return { ok: false, error: 'No held message named.' };
    if (!oneOf(decision, ['deliver', 'deny'])) return { ok: false, error: 'Deliver or deny only.' };
    return conversation.decideHeldPeer(holdId, decision);
  });

  // One subagent or background command, by the CLI's task id; the chat keeps running.
  onConv('conv:stop-task', (conversation, { taskId }) => {
    if (!str(taskId)) return { ok: false, error: 'No task named.' };
    return conversation.stopTask(taskId);
  });

  // Stopping or closing a chat that is already gone is not an error.
  handle('conv:interrupt', async ({ conversationId }) => {
    await conversations.get(conversationId)?.interrupt();
    return { ok: true };
  });

  handle('conv:dispose', ({ conversationId }) => {
    conversations.get(conversationId)?.dispose();
    conversations.delete(conversationId);
    return { ok: true };
  });

  onConv('conv:permission-mode', (conversation, { mode }) =>
    (oneOf(mode, MODES) ? conversation.setPermissionMode(mode) : { ok: false, error: 'Unknown permission mode.' }));

  onConv('conv:model', async (conversation, { model, effort }) => {
    // undefined leaves a setting as it is; null or '' resets it.
    if (!maybeStr(model) || !maybeStr(effort, 40)) return { ok: false, error: 'Unknown model or effort.' };
    return conversation.setModelAndEffort({ model, effort });
  });

  onConv('conv:models', async (conversation) => ({ ok: true, models: await conversation.supportedModels() }));

  onConv('conv:context-usage', (conversation, { detail }) => conversation.getContextUsage(oneOf(detail, ['summary', 'full']) || 'summary'));

  onConv('conv:account', async (conversation) => ({ ok: true, account: await conversation.accountInfo() }));

  onConv('conv:usage', async (conversation) => ({ ok: true, usage: await conversation.planUsage() }));

  onConv('conv:mcp-status', async (conversation) => ({ ok: true, servers: await conversation.mcpServerStatus() }));

  onConv('conv:mcp-toggle', async (conversation, { name, enabled }) => {
    if (!str(name)) return { ok: false, error: 'No connector named.' };
    return conversation.toggleMcp(name, enabled);
  });

  onConv('conv:mcp-reconnect', async (conversation, { name }) => {
    if (!str(name)) return { ok: false, error: 'No connector named.' };
    return conversation.reconnectMcp(name);
  });

  // Start an MCP server's OAuth sign-in: a web page to open, the CLI catches the redirect.
  onConv('conv:mcp-auth', async (conversation, { name }) => {
    if (!str(name)) return { ok: false, error: 'No connector named.' };
    return conversation.mcpAuthenticate(name);
  });

  // Per-connector "Always ask": force prompts under auto and bypass modes.
  onConv('conv:mcp-always-ask', (conversation, { name, ask }) => {
    if (!str(name)) return { ok: false, error: 'No connector named.' };
    if (typeof ask !== 'boolean') return { ok: false, error: 'Ask or clear only.' };
    return conversation.setMcpAlwaysAsk(name, ask);
  });

  onConv('conv:agents-skills', (conversation) => conversation.agentsAndSkills());

  onConv('conv:reload-skills', (conversation) => conversation.reloadSkillsAndStyles());

  onConv('conv:output-styles', (conversation) => conversation.outputStyles());

  onConv('conv:output-style', (conversation, { name }) => {
    if (!str(name, 200)) return { ok: false, error: 'No output style named.' };
    return conversation.setOutputStyle(name);
  });

  onConv('conv:commands', async (conversation) => ({ ok: true, commands: await conversation.supportedCommands() }));

  // `/compact <instructions>`: what to keep, added to the app's own steering.
  onConv('conv:compact', (conversation, { instructions }) => {
    if (instructions !== undefined && instructions !== null && typeof instructions !== 'string') {
      return { ok: false, error: 'Compact instructions must be text.' };
    }
    return conversation.compact(instructions?.trim().slice(0, 2000) || undefined);
  });

  onConv('conv:rewind-files', async (conversation, { userMessageId, dryRun }) => {
    if (!str(userMessageId)) return { ok: false, error: 'No message named.' };
    return conversation.rewindFiles(userMessageId, { dryRun: Boolean(dryRun) });
  });
}

module.exports = { register };
