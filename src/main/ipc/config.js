'use strict';
/**
 * IPC for the MCP Servers and Plugins sheet: list, add and remove MCP
 * servers, and list, install, uninstall, enable and disable plugins and
 * marketplaces, for one provider's config folder. Every change runs Claude
 * Code's own subcommands (mcp-servers.js, plugins.js); running chats that the change
 * reaches are brought up to date through their SDK query.
 *
 * A target is a provider id, or `~` for ~/.claude itself: providers that
 * load MCP servers and plugins live from ~/.claude are managed there.
 */

const os = require('node:os');
const profiles = require('../profiles-store');
const { DEFAULT_CONFIG_DIR } = profiles;
const { resolveProfile } = require('../profiles');
const { ROUTING_ENV } = require('../provider-routing');
const setupSync = require('../setup-sync');
const { claudeBinary } = require('../cli-binary');
const { caller } = require('../config-cli');
const mcp = require('../mcp-servers');
const plugins = require('../plugins');
const { refreshChat, reaches, liveParts } = require('../chat-refresh');
const { handle, providerOfTarget } = require('./common');

const DEFAULT_TARGET = '~';

const call = caller({ binary: claudeBinary });

/** The env for ~/.claude: this process's, without anything that routes requests or picks a folder. */
function defaultEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!ROUTING_ENV.test(key)) env[key] = value;
  return env;
}

/** `{ id, label, configDir, env }` for a target id. Throws when the provider cannot run. */
function targetOf(id) {
  const provider = providerOfTarget(id);
  if (!provider) {
    return { id: DEFAULT_TARGET, label: '~/.claude', configDir: DEFAULT_CONFIG_DIR, env: defaultEnv() };
  }
  const { env } = resolveProfile(id, { sync: false });
  return { id, label: provider.label, configDir: profiles.configDirOf(provider), env };
}

/**
 * Bring every running chat the change reaches up to date. Returns notes for
 * chats that could not take it now.
 */
async function refreshChats(conversations, target, { cwd, scope = 'user', part, change }) {
  const notes = [];
  let refreshed = 0;
  for (const conversation of conversations.values()) {
    const provider = profiles.getProvider(conversation.profileId);
    if (!provider) continue;
    const chat = { chatDir: profiles.configDirOf(provider), chatCwd: conversation.cwd, live: liveParts(provider) };
    if (!reaches(chat, { targetDir: target.configDir, cwd: cwd || os.homedir(), scope, part })) continue;
    const extra = part === 'plugins' && chat.live.plugins ? { plugins: setupSync.enabledPlugins(DEFAULT_CONFIG_DIR) } : {};
    const result = await refreshChat(conversation, { ...change, ...extra });
    if (result.ok) refreshed += 1;
    else if (result.note && !notes.includes(result.note)) notes.push(result.note);
  }
  return { refreshed, notes };
}

function register({ conversations }) {
  /** Providers to manage, plus ~/.claude, and what each loads live from it. */
  handle('config:targets', () => ({
    ok: true,
    targets: [
      { id: DEFAULT_TARGET, label: '~/.claude (your own setup)', configDir: DEFAULT_CONFIG_DIR, isDefault: true, live: { mcp: false, plugins: false } },
      ...profiles.describeProviders().map((p) => ({
        id: p.id,
        label: p.label,
        configDir: p.configDir,
        isDefault: profiles.isDefaultDir(p.configDir),
        live: profiles.isDefaultDir(p.configDir) ? { mcp: false, plugins: false } : liveParts(p),
      })),
    ],
  }));

  handle('config:servers', (payload) => ({ ok: true, servers: mcp.listServers(targetOf(payload.profileId), { cwd: payload.cwd }) }));

  handle('config:check-servers', async (payload) => ({ ok: true, health: await mcp.checkServers(call, targetOf(payload.profileId), { cwd: payload.cwd }) }));

  handle('config:add-server', async (form) => {
    const target = targetOf(form.profileId);
    const added = await mcp.addServer(call, target, form);
    // Main keeps the config (with any secret) only long enough to hand it to running chats.
    const config = mcp.serverConfigOf(form);
    const refresh = await refreshChats(conversations, target, {
      cwd: form.cwd, scope: added.scope, part: 'mcp', change: { kind: 'server-added', name: added.name, config },
    });
    return { ok: true, ...added, ...refresh };
  });

  handle('config:remove-server', async (payload) => {
    const target = targetOf(payload.profileId);
    const removed = await mcp.removeServer(call, target, payload);
    const refresh = await refreshChats(conversations, target, {
      cwd: payload.cwd, scope: payload.scope || 'user', part: 'mcp', change: { kind: 'server-removed', name: removed.name },
    });
    return { ok: true, ...removed, ...refresh };
  });

  handle('config:plugins', async (payload) => ({ ok: true, ...(await plugins.listPlugins(call, targetOf(payload.profileId), { cwd: payload.cwd })) }));

  handle('config:available-plugins', async (payload) => ({ ok: true, available: await plugins.availablePlugins(call, targetOf(payload.profileId), { cwd: payload.cwd }) }));

  /** Each plugin change: run it, then reload plugins in the chats it reaches. */
  const pluginChange = (fn) => async (payload) => {
    const target = targetOf(payload.profileId);
    const result = await fn(target, payload);
    const refresh = await refreshChats(conversations, target, {
      cwd: payload.cwd, scope: payload.scope || 'user', part: 'plugins', change: { kind: 'plugins' },
    });
    return { ok: true, ...result, ...refresh };
  };

  handle('config:install-plugin', pluginChange((t, p) => plugins.installPlugin(call, t, p)));
  handle('config:uninstall-plugin', pluginChange((t, p) => plugins.uninstallPlugin(call, t, p)));
  handle('config:plugin-enabled', pluginChange((t, p) => plugins.setPluginEnabled(call, t, p)));
  handle('config:add-marketplace', async (payload) => {
    const target = targetOf(payload.profileId);
    return { ok: true, ...(await plugins.addMarketplace(call, target, payload)) };
  });
  handle('config:remove-marketplace', pluginChange((t, p) => plugins.removeMarketplace(call, t, p)));
}

module.exports = { register, targetOf, refreshChats };
