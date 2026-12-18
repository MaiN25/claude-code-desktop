'use strict';
/**
 * Bringing running chats up to date after an MCP server or plugin change.
 *
 * A change made through Claude Code's subcommands (mcp-servers.js, plugins.js) only reaches chats started
 * afterwards. This module decides which open chats a change reaches (`reaches`,
 * `liveParts`) and applies it to each through its SDK query (`refreshChat`).
 * The trap: setMcpServers replaces the whole set this app handed a chat, so
 * every later call must name all of them, or the earlier ones go.
 */

const path = require('node:path');
const { samePath } = require('./platform');
const setupSync = require('./setup-sync');
const { DEFAULT_CONFIG_DIR } = require('./profiles-store');

/** Servers this app handed a chat with setMcpServers, per chat: later calls must name them all, or they go. */
const liveServers = new WeakMap();

async function addServerLive(conversation, { name, config }) {
  const map = liveServers.get(conversation) || {};
  map[name] = config;
  liveServers.set(conversation, map);
  const r = await conversation.query.setMcpServers({ ...map });
  return r?.errors?.[name] ? { ok: false, note: `${name} was added, but did not connect in this chat yet.` } : { ok: true };
}

/** Drop a server this app added; switch off one the chat loaded itself. */
async function removeServerLive(conversation, { name }) {
  const map = liveServers.get(conversation);
  if (map && map[name]) {
    delete map[name];
    await conversation.query.setMcpServers({ ...map });
  } else {
    await conversation.query.toggleMcpServer(name, false);
  }
  return { ok: true };
}

/** Reload plugins from disk, loading `plugins` (local paths) as well. */
async function reloadPluginsLive(conversation, { plugins }) {
  const add = (plugins || []).filter((p) => p && p.type === 'local' && path.isAbsolute(p.path));
  await conversation.query.reloadPlugins({ refuseIfBusy: true, ...(add.length ? { addPlugins: add } : {}) });
  return { ok: true };
}

/**
 * Bring a running chat up to date after a change, through its SDK query:
 * a new server is added with setMcpServers, a removed one switched off (or
 * dropped, if this app added it), plugins reloaded from disk. `plugins` are
 * extra local plugin paths to load (a live-synced provider's). Never throws.
 * @returns {Promise<{ ok: boolean, note?: string }>}
 */
async function refreshChat(conversation, change) {
  if (!conversation?.query) return { ok: false, note: 'The chat is not attached.' };
  try {
    if (change.kind === 'server-added' && change.config) return await addServerLive(conversation, change);
    if (change.kind === 'server-removed') return await removeServerLive(conversation, change);
    if (change.kind === 'plugins') return await reloadPluginsLive(conversation, change);
    return { ok: true };
  } catch (err) {
    if (err?.errorCode === 'reload_plugins_busy') return { ok: false, note: 'The chat is busy: plugins reload in chats started from now on.' };
    return { ok: false, note: `The open chat could not pick up the change: ${String(err?.message || err).slice(0, 200)}` };
  }
}

/**
 * Whether a change to `targetDir` (in `cwd` for local and project scope)
 * reaches a chat: one on that config folder, or one whose provider loads
 * MCP servers or plugins live from ~/.claude when the change was there.
 */
function reaches({ chatDir, chatCwd, live }, { targetDir, cwd, scope, part }) {
  const sameFolder = samePath(chatDir, targetDir) || (live?.[part] && samePath(targetDir, DEFAULT_CONFIG_DIR) && (part !== 'mcp' || scope === 'user'));
  if (!sameFolder) return false;
  if (scope === 'local' || scope === 'project') return samePath(chatCwd, cwd);
  return true;
}

/** What a provider's live sync loads from ~/.claude: `{ mcp, plugins }`. */
function liveParts(provider) {
  const o = setupSync.optionsOf(provider || {});
  return { mcp: o.mode === 'auto' && Boolean(o.parts.mcp), plugins: o.mode === 'auto' && Boolean(o.parts.plugins) };
}

module.exports = { refreshChat, reaches, liveParts };
