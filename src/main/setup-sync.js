'use strict';
/**
 * Bring your own setup from ~/.claude into a provider's own config folder.
 *
 * A provider with its own CLAUDE_CONFIG_DIR keeps its login and history apart,
 * but Claude Code also reads how you work from that folder: CLAUDE.md, skills,
 * agents, commands, output styles, plugins, MCP servers and settings. Without
 * a copy, a chat on that provider silently runs without your instructions.
 *
 * What is copied is your choice, part by part, and so is when: once when the
 * provider is added and whenever you ask (`manual`), or also at every chat
 * start (`auto`). Copies, not links, so nothing changes in a provider until
 * you sync it. Copies are additive: a file you deleted from ~/.claude stays in
 * the provider until you remove it there.
 *
 * Never copied: credentials, the account file, history, live sessions, the
 * model, and any env variable that routes requests or picks a provider. Never
 * written: the default folder itself, or any place that resolves into it (a
 * provider's `plugins` folder linked to ~/.claude/plugins, for example).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('./json-file');

/** The parts of a setup, in the order the provider editor lists them. */
const PARTS = [
  { id: 'instructions', label: 'Instructions', hint: 'CLAUDE.md' },
  { id: 'skills', label: 'Skills', hint: 'skills/' },
  { id: 'agents', label: 'Agents', hint: 'agents/' },
  { id: 'commands', label: 'Commands', hint: 'commands/' },
  { id: 'outputStyles', label: 'Output styles', hint: 'output-styles/' },
  { id: 'plugins', label: 'Plugins', hint: 'installed plugins and marketplaces' },
  { id: 'mcp', label: 'MCP servers', hint: 'from ~/.claude.json' },
  { id: 'settings', label: 'Settings', hint: 'permissions, hooks, status line, output style, env' },
];

const MODES = ['manual', 'auto'];

/** Files and folders each part copies, relative to the config folder. */
const COPIES = {
  instructions: [{ rel: 'CLAUDE.md' }],
  skills: [{ rel: 'skills', dir: true }],
  agents: [{ rel: 'agents', dir: true }],
  commands: [{ rel: 'commands', dir: true }],
  outputStyles: [{ rel: 'output-styles', dir: true }],
  // The lists only: they point at the installed copies under ~/.claude/plugins/cache.
  plugins: [{ rel: path.join('plugins', 'installed_plugins.json') }, { rel: path.join('plugins', 'known_marketplaces.json') }],
};

/** settings.json keys each part carries. */
const SETTINGS_KEYS = {
  plugins: ['enabledPlugins', 'extraKnownMarketplaces', 'pluginConfigs'],
  settings: ['permissions', 'hooks', 'statusLine', 'outputStyle', 'env', 'attribution', 'includeCoAuthoredBy'],
};

/**
 * env variables never carried over: they pick the backend, the endpoint, the
 * credentials or the config folder, which are the provider's own business.
 */
const BLOCKED_ENV = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CONFIG_DIR$|AWS_|CLOUD_ML_REGION$|GOOGLE_|VERTEX_|CLAUDE_CODE_OAUTH_TOKEN$)/;

const MCP_FILE = 'shared-mcp.json';
const SETTINGS_FILE = 'shared-settings.json';

const allParts = (on) => Object.fromEntries(PARTS.map((p) => [p.id, on]));

/**
 * A provider's sync choices. Providers saved before parts existed had one
 * switch, `shareConnectors`, which shared MCP servers and plugin settings at
 * every start: that is kept as it was.
 * @returns {{ mode: 'manual'|'auto', parts: Record<string, boolean>, lastSyncedAt: number|null }}
 */
function optionsOf(provider = {}) {
  const sync = provider.sync;
  if (sync && typeof sync === 'object') {
    const parts = allParts(false);
    for (const p of PARTS) parts[p.id] = Boolean(sync.parts?.[p.id]);
    return { mode: MODES.includes(sync.mode) ? sync.mode : 'manual', parts, lastSyncedAt: sync.lastSyncedAt || null };
  }
  if (provider.shareConnectors) return { mode: 'auto', parts: { ...allParts(false), mcp: true, plugins: true }, lastSyncedAt: null };
  return { mode: 'manual', parts: allParts(true), lastSyncedAt: null };
}

/** Sync choices from the editor, cleaned: known parts and modes only. */
function cleanOptions(input = {}, previous = {}) {
  const parts = allParts(false);
  for (const p of PARTS) parts[p.id] = Boolean(input.parts?.[p.id]);
  return {
    mode: MODES.includes(input.mode) ? input.mode : 'manual',
    parts,
    lastSyncedAt: previous.lastSyncedAt || null,
  };
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** The real path of `p`, or of its nearest folder that exists, joined with the rest. */
function resolvedTarget(p) {
  let at = p;
  const rest = [];
  while (!fs.existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return p;
    rest.unshift(path.basename(at));
    at = up;
  }
  return path.join(realpathOrNull(at) || at, ...rest);
}

/** True when writing `target` would write inside `root` (through a link, say). */
function landsIn(target, root) {
  const real = resolvedTarget(target);
  const base = realpathOrNull(root) || root;
  return real === base || real.startsWith(base + path.sep);
}

/** Copy a folder's entries over the target's, leaving entries only the target has. Hidden top-level entries (.trash) stay behind. */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  let count = 0;
  for (const name of fs.readdirSync(src)) {
    if (name.startsWith('.')) continue;
    fs.cpSync(path.join(src, name), path.join(dst, name), { recursive: true, force: true });
    count += 1;
  }
  return count;
}

/** The settings snapshot for the chosen parts, with env scrubbed of anything that routes requests. */
function settingsSnapshot(defaultDir, parts) {
  const source = readJson(path.join(defaultDir, 'settings.json'), null);
  if (!source) return null;
  const out = {};
  for (const [part, keys] of Object.entries(SETTINGS_KEYS)) {
    if (!parts[part]) continue;
    for (const key of keys) if (key in source) out[key] = source[key];
  }
  if (out.env && typeof out.env === 'object') {
    out.env = Object.fromEntries(Object.entries(out.env).filter(([k]) => !BLOCKED_ENV.test(k)));
    if (!Object.keys(out.env).length) delete out.env;
  }
  return out;
}

/**
 * Copy the chosen parts of the default setup into `configDir`. Never throws
 * for I/O: a part that cannot be written becomes a warning, and the other
 * parts are still copied. `ok` is false when the folder cannot be used, or
 * when every part that was tried failed.
 * @param {string} configDir the provider's own config folder
 * @param {Record<string, boolean>} parts which parts to copy
 * @param {{ defaultDir?: string, home?: string }} [where] for tests
 * @returns {{ ok: boolean, copied: string[], skipped: string[], warnings: string[], at: number }}
 */
function syncSetup(configDir, parts, { defaultDir = path.join(os.homedir(), '.claude'), home = os.homedir() } = {}) {
  const result = { ok: true, copied: [], skipped: [], warnings: [], at: Date.now() };
  if (!configDir || landsIn(configDir, defaultDir) || landsIn(defaultDir, configDir)) {
    return { ...result, ok: false, warnings: ['This provider uses your default folder, so there is nothing to sync.'] };
  }
  try {
    fs.mkdirSync(configDir, { recursive: true });
  } catch (err) {
    return { ...result, ok: false, warnings: [`Could not create ${configDir} (${err.message}).`] };
  }
  const label = (id) => PARTS.find((p) => p.id === id).label;
  let failed = 0;
  const fail = (text) => {
    failed += 1;
    result.warnings.push(text);
  };

  for (const [part, items] of Object.entries(COPIES)) {
    if (!parts[part]) continue;
    let did = false;
    for (const { rel, dir } of items) {
      const src = path.join(defaultDir, rel);
      const dst = path.join(configDir, rel);
      if (!fs.existsSync(src)) continue;
      if (landsIn(dst, defaultDir)) {
        result.skipped.push(`${label(part)}: ${rel} already points at your default folder`);
        continue;
      }
      try {
        if (dir) copyDir(src, dst);
        else {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
        did = true;
      } catch (err) {
        fail(`${label(part)}: could not copy ${rel} (${err.message})`);
      }
    }
    if (did) result.copied.push(label(part));
  }

  if (parts.mcp) {
    const main = readJson(path.join(home, '.claude.json'), null);
    if (main) {
      try {
        writeJson(path.join(configDir, MCP_FILE), { mcpServers: main.mcpServers ?? {} }, { mode: 0o600, indent: 2 });
        result.copied.push(label('mcp'));
      } catch (err) {
        fail(`${label('mcp')}: could not write ${MCP_FILE} (${err.message})`);
      }
    } else {
      result.warnings.push('MCP servers: could not read ~/.claude.json.');
    }
  }

  if (parts.settings || parts.plugins) {
    const snapshot = settingsSnapshot(defaultDir, parts);
    if (snapshot) {
      try {
        // Mode 600: env and hooks can carry tokens.
        writeJson(path.join(configDir, SETTINGS_FILE), snapshot, { mode: 0o600, indent: 2 });
        if (parts.settings) result.copied.push(label('settings'));
      } catch (err) {
        fail(`${label('settings')}: could not write ${SETTINGS_FILE} (${err.message})`);
      }
    } else {
      result.warnings.push('Settings: could not read ~/.claude/settings.json.');
    }
  }
  if (failed && !result.copied.length) result.ok = false;
  return result;
}

/**
 * The CLI flags and settings that load what was synced: the MCP list as
 * --mcp-config, and the settings snapshot, which the runner merges into the
 * SDK's single `settings` option. Reads the last sync; copies nothing.
 */
function syncedFlags(configDir, parts) {
  const extraArgs = {};
  let settings = {};
  if (parts.mcp && fs.existsSync(path.join(configDir, MCP_FILE))) extraArgs['mcp-config'] = path.join(configDir, MCP_FILE);
  if (parts.settings || parts.plugins) {
    const snapshot = readJson(path.join(configDir, SETTINGS_FILE), {}) || {};
    for (const [part, keys] of Object.entries(SETTINGS_KEYS)) {
      if (!parts[part]) continue;
      for (const key of keys) if (key in snapshot) settings[key] = snapshot[key];
    }
  }
  return { extraArgs, settings };
}

/** One line for a banner: what a sync did. */
function describeResult(name, result) {
  if (!result.ok) return `${name}: ${result.warnings[0] || 'nothing synced.'}`;
  const what = result.copied.length ? result.copied.join(', ') : 'nothing (none of the chosen parts exist in ~/.claude)';
  return `${name}: synced ${what}.`;
}

module.exports = { PARTS, MODES, optionsOf, cleanOptions, syncSetup, syncedFlags, describeResult, landsIn, BLOCKED_ENV };
