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
const { handle, onConv: onConvIn, okOr, existingDir, strings, NOT_RUNNING } = require('./common');

function register({ conversations, send }) {
  const onConv = (channel, fn) => onConvIn(conversations, channel, fn);

  handle('conv:start', async ({ profileId, cwd, resume, permissionMode, model, effort, mcpOff, allowTools }) => {
    const wanted = typeof cwd === 'string' && cwd ? cwd : os.homedir();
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
      resume,
      permissionMode: permissionMode || 'default',
      model: model || undefined,
      effort: effort || undefined,
      ...costPrefs(loadPrefs()),
      mcpOff: strings(mcpOff),
      allowTools: strings(allowTools),
      emit: (event) => send('conv:event', event),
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

  onConv('conv:cancel-queued', async (conversation, { uuid }) => ({ ok: true, cancelled: await conversation.cancelQueued(String(uuid || '')) }));

  onConv('conv:permission', (conversation, { requestId, decision, message, updatedInput }) => {
    const input = updatedInput && typeof updatedInput === 'object' ? updatedInput : undefined;
    const why = typeof message === 'string' ? message.slice(0, 4000) : undefined;
    return okOr(conversation.respondToPermission(requestId, decision, why, input), 'That request is no longer waiting for an answer.');
  });

  onConv('conv:sub-chat', (conversation, { requestId, choice, title }) =>
    okOr(
      conversation.respondToSubChat(String(requestId || ''), choice, typeof title === 'string' ? title : undefined),
      'That suggestion is no longer waiting for an answer.',
    ));

  // A message another session sent, held by Claude Code until a person answers.
  onConv('conv:peer-hold', (conversation, { holdId, decision }) => {
    if (typeof holdId !== 'string' || !holdId || holdId.length > 200) return { ok: false, error: 'No held message named.' };
    if (decision !== 'deliver' && decision !== 'deny') return { ok: false, error: 'Deliver or deny only.' };
    return conversation.decideHeldPeer(holdId, decision);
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

  onConv('conv:permission-mode', (conversation, { mode }) => conversation.setPermissionMode(mode));

  onConv('conv:model', async (conversation, { model, effort }) =>
    okOr(await conversation.setModelAndEffort({ model, effort }), 'Could not change the model or effort.'));

  onConv('conv:models', async (conversation) => ({ ok: true, models: await conversation.supportedModels() }));

  onConv('conv:context-usage', async (conversation, { detail }) => ({ ok: true, usage: await conversation.getContextUsage(detail || 'summary') }));

  onConv('conv:mcp-status', async (conversation) => ({ ok: true, servers: await conversation.mcpServerStatus() }));

  onConv('conv:mcp-toggle', async (conversation, { name, enabled }) => {
    if (typeof name !== 'string') return { ok: false, error: 'No connector named.' };
    return okOr(await conversation.toggleMcp(name, enabled), `Could not turn ${name} ${enabled ? 'on' : 'off'}.`);
  });

  onConv('conv:mcp-reconnect', async (conversation, { name }) => {
    if (typeof name !== 'string' || !name) return { ok: false, error: 'No connector named.' };
    return conversation.reconnectMcp(name);
  });

  onConv('conv:commands', async (conversation) => ({ ok: true, commands: await conversation.supportedCommands() }));

  // `/compact <instructions>`: what to keep, added to the app's own steering.
  onConv('conv:compact', (conversation, { instructions }) => {
    if (instructions !== undefined && instructions !== null && typeof instructions !== 'string') {
      return { ok: false, error: 'Compact instructions must be text.' };
    }
    return okOr(conversation.compact(instructions?.trim().slice(0, 2000) || undefined), NOT_RUNNING);
  });

  onConv('conv:rewind-files', async (conversation, { userMessageId, dryRun }) => ({
    ok: true,
    ...(await conversation.rewindFiles(userMessageId, { dryRun: Boolean(dryRun) })),
  }));
}

module.exports = { register };
