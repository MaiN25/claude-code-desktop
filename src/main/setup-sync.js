'use strict';
/**
 * Bring your own setup from ~/.claude into a provider's own config folder.
 *
 * A provider with its own CLAUDE_CONFIG_DIR keeps its login and history apart,
 * but Claude Code also reads how you work from that folder: CLAUDE.md, skills,
 * agents, commands, output styles, plugins, MCP servers and settings. Without
 * them, a chat on that provider silently runs without your instructions.
 *
 * Which parts come along is your choice, part by part, and so is how:
 *
 *  - `auto` (live): at every chat start, the settings, MCP servers and plugins
 *    are read from ~/.claude and handed to the SDK in memory; nothing of them
 *    is written. CLAUDE.md becomes one import line, `@~/.claude/CLAUDE.md`,
 *    so Claude Code reads yours as it is. Skills, agents, commands and output
 *    styles have no live loader that keeps their names, so they are copied,
 *    but only when ~/.claude changed since the last copy.
 *  - `manual` (snapshot): the same parts are copied when you ask (on add,
 *    Sync now, the menu), and a chat loads only what the last recorded sync
 *    wrote.
 *
 * Copied folders mirror ~/.claude: an entry the app copied before and you
 * have since deleted goes from the provider too. An entry only the provider
 * has is never touched. Plugins are never copied: their installed copies are
 * loaded from ~/.claude/plugins by path, read only.
 *
 * Never carried over: credentials, the account file, history, live sessions,
 * the model, and any env variable that routes requests or picks a provider.
 * Never written: the default folder itself, or any place that resolves into it
 * (a provider's `skills` folder linked to ~/.claude/skills, for example).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('./json-file');
const { isInside } = require('./platform');

/** The parts of a setup, in the order the provider editor lists them. */
const PARTS = [
  { id: 'instructions', label: 'Instructions', hint: 'CLAUDE.md' },
  { id: 'skills', label: 'Skills', hint: 'skills/' },
  { id: 'agents', label: 'Agents', hint: 'agents/' },
  { id: 'commands', label: 'Commands', hint: 'commands/' },
  { id: 'outputStyles', label: 'Output styles', hint: 'output-styles/' },
  { id: 'plugins', label: 'Plugins', hint: 'enabled plugins, loaded from ~/.claude/plugins' },
  { id: 'mcp', label: 'MCP servers', hint: 'from ~/.claude.json' },
  { id: 'settings', label: 'Settings', hint: 'permissions, hooks, status line, output style, env' },
];

const MODES = ['manual', 'auto'];

/** Folders each part copies, relative to the config folder. */
const FOLDERS = { skills: 'skills', agents: 'agents', commands: 'commands', outputStyles: 'output-styles' };

/**
 * settings.json keys each part carries. Plugins come in through the SDK's
 * `plugins` option, so `enabledPlugins` and `extraKnownMarketplaces` stay
 * behind: in a provider's settings they make its CLI look for, or install,
 * plugins of its own.
 */
const SETTINGS_KEYS = {
  plugins: ['pluginConfigs'],
  settings: ['permissions', 'hooks', 'statusLine', 'outputStyle', 'env', 'attribution', 'includeCoAuthoredBy'],
};

/**
 * env variables that pick the backend, the endpoint, the credentials or the
 * config folder: the provider's own business. profiles.js strips these from
 * every chat's environment before the provider sets its own. Matched without
 * case: Windows reads env names that way.
 */
const ROUTING_ENV =
  /^(ANTHROPIC_\w*|CLAUDE_CODE_USE_\w+|CLAUDE_CODE_SKIP_\w+_AUTH|CLAUDE_CODE_OAUTH_\w+|AWS_BEARER_TOKEN_BEDROCK|VERTEX_REGION_\w+|CLOUD_ML_REGION|CLAUDE_CONFIG_DIR)$/i;

/** env variables never carried over in settings: the routing ones, and any cloud credentials. */
const BLOCKED_ENV = { test: (key) => ROUTING_ENV.test(key) || /^(AWS_|GOOGLE_|VERTEX_)/i.test(key) };

/** Snapshot files a manual sync writes into the provider's folder. */
const MCP_FILE = 'shared-mcp.json';
const SETTINGS_FILE = 'shared-settings.json';
/** What the app put in the provider's folder, so a later sync can tell its own copies from yours. */
const MANIFEST_FILE = '.ccd-sync.json';
/** Plugin lists older versions copied: they point into ~/.claude/plugins. */
const OLD_PLUGIN_LISTS = ['installed_plugins.json', 'known_marketplaces.json'];

/** A snapshot file counts as the last sync's when written at most this long before it was recorded. */
const CLOCK_SLACK_MS = 2000;

const allParts = (on) => Object.fromEntries(PARTS.map((p) => [p.id, on]));
const labelOf = (id) => PARTS.find((p) => p.id === id).label;
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * A provider's sync choices. Providers saved before parts existed had one
 * switch, `shareConnectors`: on, they move to live loading of every part; set
 * off, to snapshots of every part, loaded only once you sync.
 * @returns {{ mode: 'manual'|'auto', parts: Record<string, boolean>, lastSyncedAt: number|null }}
 */
function optionsOf(provider = {}) {
  const sync = provider.sync;
  if (sync && typeof sync === 'object') {
    const parts = allParts(false);
    for (const p of PARTS) parts[p.id] = Boolean(sync.parts?.[p.id]);
    return { mode: MODES.includes(sync.mode) ? sync.mode : 'manual', parts, lastSyncedAt: sync.lastSyncedAt || null };
  }
  if (provider.shareConnectors) return { mode: 'auto', parts: allParts(true), lastSyncedAt: null };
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

/**
 * True when writing `target` would write inside `root`: through a link, or
 * by a name that differs only in case on macOS and Windows (`~/.Claude`).
 */
const landsIn = (target, root) => isInside(target, root);

/** The line a provider's CLAUDE.md holds to read yours live. Forward slashes: Claude Code reads imports that way everywhere. */
const importLine = (defaultDir) => `@${path.join(defaultDir, 'CLAUDE.md').split(path.sep).join('/')}`;

/* --------------------------------- reading -------------------------------- */

/** The settings for the chosen parts from ~/.claude/settings.json, with env scrubbed of anything that routes requests. */
function settingsSnapshot(defaultDir, parts) {
  const source = readJson(path.join(defaultDir, 'settings.json'), null);
  if (!source || typeof source !== 'object') return null;
  return pickSettings(source, parts);
}

function pickSettings(source, parts) {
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

/** Your user-level MCP servers from ~/.claude.json: the servers only, never the account. Null when it cannot be read. */
function mcpServersOf(home) {
  const main = readJson(path.join(home, '.claude.json'), null);
  if (!main || typeof main !== 'object') return null;
  return main.mcpServers && typeof main.mcpServers === 'object' ? main.mcpServers : {};
}

/**
 * Your enabled plugins, as SDK `plugins` entries: the installed copy of each
 * plugin ~/.claude/settings.json turns on, from
 * ~/.claude/plugins/installed_plugins.json (user scope only: a project's
 * plugins belong to that project). Read only: nothing is written there.
 * @returns {{ type: 'local', path: string }[]}
 */
function enabledPlugins(defaultDir) {
  const installed = readJson(path.join(defaultDir, 'plugins', 'installed_plugins.json'), null);
  const enabled = readJson(path.join(defaultDir, 'settings.json'), null)?.enabledPlugins || {};
  const out = [];
  const seen = new Set();
  for (const [id, raw] of Object.entries(installed?.plugins || {})) {
    if (!enabled[id]) continue;
    const entries = Array.isArray(raw) ? raw : [raw];
    const entry = entries.find((e) => e && typeof e === 'object' && (!e.scope || e.scope === 'user'));
    const dir = typeof entry?.installPath === 'string' ? entry.installPath : '';
    if (!dir || !path.isAbsolute(dir) || seen.has(dir) || !fs.existsSync(dir)) continue;
    seen.add(dir);
    out.push({ type: 'local', path: dir });
  }
  return out;
}

/* --------------------------------- copying -------------------------------- */

function readManifest(configDir) {
  const m = readJson(path.join(configDir, MANIFEST_FILE), null);
  return m && typeof m === 'object' ? { entries: {}, signatures: {}, ...m } : { entries: {}, signatures: {} };
}

/** A plain entry name, never a path: the manifest sits in a folder other tools write to. */
const plainName = (name) => typeof name === 'string' && name && name === path.basename(name) && name !== '.' && name !== '..';

/** Names, sizes and times of everything under a folder: changes when anything in it does. */
function signatureOf(dir) {
  const lines = [];
  const walk = (at, rel, depth) => {
    let names;
    try {
      names = fs.readdirSync(at).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (!rel && name.startsWith('.')) continue;
      const full = path.join(at, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      const r = rel ? `${rel}/${name}` : name;
      lines.push(`${r}:${st.isDirectory() ? 'd' : st.size}:${Math.round(st.mtimeMs)}`);
      if (st.isDirectory() && depth < 12) walk(full, r, depth + 1);
    }
  };
  walk(dir, '', 0);
  return hash(lines.join('\n'));
}

/**
 * Make `dst` hold `src`'s top-level entries: copy each, and remove the ones
 * the app copied before (`previous`) that `src` no longer has. Hidden
 * top-level entries (.trash) stay behind. Returns the names now copied.
 */
function mirrorDir(src, dst, previous) {
  const names = fs.existsSync(src) ? fs.readdirSync(src).filter((n) => !n.startsWith('.')) : [];
  for (const name of previous) {
    if (plainName(name) && !names.includes(name)) fs.rmSync(path.join(dst, name), { recursive: true, force: true });
  }
  if (names.length) fs.mkdirSync(dst, { recursive: true });
  for (const name of names) fs.cpSync(path.join(src, name), path.join(dst, name), { recursive: true, force: true });
  return names;
}

/**
 * The provider's CLAUDE.md: kept as the import line in auto mode, a copy of
 * yours in manual mode, and never replaced when you wrote it yourself. A file
 * is the app's when it is the import line, what the last sync wrote, or the
 * same text as yours.
 */
function placeInstructions(configDir, defaultDir, { mode, on }, manifest, result) {
  const dst = path.join(configDir, 'CLAUDE.md');
  const src = path.join(defaultDir, 'CLAUDE.md');
  const line = importLine(defaultDir);
  const read = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  const current = read(dst);
  const source = read(src);
  const ours =
    current === null ||
    current.trim() === line ||
    (manifest.instructions && hash(current) === manifest.instructions) ||
    (source !== null && current === source);
  if (!ours) {
    if (on) result.warnings.push(`Instructions: ${dst} is your own, so it was left as it is and ~/.claude/CLAUDE.md is not loaded.`);
    return;
  }
  if (!on || source === null) {
    if (current !== null) fs.rmSync(dst, { force: true });
    delete manifest.instructions;
    return;
  }
  const text = mode === 'auto' ? `${line}\n` : source;
  if (current !== text) fs.writeFileSync(dst, text);
  manifest.instructions = hash(text);
  result.copied.push(labelOf('instructions'));
}

/** Plugin lists an older version copied into the provider: they let its CLI write into ~/.claude/plugins. Set aside, never deleted. */
function setAsideOldPluginLists(configDir, defaultDir, result) {
  const dir = path.join(configDir, 'plugins');
  if (!fs.existsSync(dir) || landsIn(dir, defaultDir)) return;
  const pointsIn = (value) =>
    typeof value === 'string' ? path.isAbsolute(value) && landsIn(value, defaultDir) : value && typeof value === 'object' && Object.values(value).some(pointsIn);
  for (const name of OLD_PLUGIN_LISTS) {
    const file = path.join(dir, name);
    const list = readJson(file, null);
    if (!list || !pointsIn(list)) continue;
    try {
      fs.renameSync(file, `${file}.ccd-old`);
      result.skipped.push(`Plugins: set aside plugins/${name}, which pointed into ~/.claude/plugins (plugins now load from there directly).`);
    } catch (err) {
      result.warnings.push(`Plugins: could not set aside plugins/${name} (${err.message}).`);
    }
  }
}

/**
 * Bring the chosen parts of the default setup into `configDir`. In `auto`
 * mode this places the CLAUDE.md import line and mirrors the copied folders
 * (skipping any whose source has not changed); in `manual` mode it also
 * copies CLAUDE.md and writes the settings and MCP snapshots. Never throws for
 * I/O: a part that cannot be written becomes a warning, and the other parts
 * still go. `ok` is false when the folder cannot be used, or when every part
 * that was tried failed.
 * @param {string} configDir the provider's own config folder
 * @param {Record<string, boolean>} parts which parts to bring
 * @param {{ defaultDir?: string, home?: string, mode?: 'manual'|'auto' }} [where]
 * @returns {{ ok: boolean, copied: string[], skipped: string[], warnings: string[], at: number }}
 */
function syncSetup(configDir, parts, { defaultDir = path.join(os.homedir(), '.claude'), home = os.homedir(), mode = 'manual' } = {}) {
  const result = { ok: true, copied: [], skipped: [], warnings: [], at: Date.now() };
  if (!configDir || landsIn(configDir, defaultDir) || landsIn(defaultDir, configDir)) {
    return { ...result, ok: false, warnings: ['This provider uses your default folder, so there is nothing to sync.'] };
  }
  try {
    fs.mkdirSync(configDir, { recursive: true });
  } catch (err) {
    return { ...result, ok: false, warnings: [`Could not create ${configDir} (${err.message}).`] };
  }
  const manifest = readManifest(configDir);
  let failed = 0;
  const fail = (text) => {
    failed += 1;
    result.warnings.push(text);
  };

  try {
    placeInstructions(configDir, defaultDir, { mode, on: Boolean(parts.instructions) }, manifest, result);
  } catch (err) {
    fail(`${labelOf('instructions')}: could not write CLAUDE.md (${err.message})`);
  }

  for (const [part, rel] of Object.entries(FOLDERS)) {
    const src = path.join(defaultDir, rel);
    const dst = path.join(configDir, rel);
    const previous = Array.isArray(manifest.entries[part]) ? manifest.entries[part] : [];
    if (!parts[part] && !previous.length) continue;
    if (landsIn(dst, defaultDir)) {
      if (parts[part]) result.skipped.push(`${labelOf(part)}: ${rel} already points at your default folder`);
      continue;
    }
    const sig = parts[part] ? signatureOf(src) : null;
    const intact = previous.every((n) => !plainName(n) || fs.existsSync(path.join(dst, n)));
    if (sig && sig === manifest.signatures[part] && intact) {
      if (previous.length) result.copied.push(labelOf(part));
      continue;
    }
    try {
      // A part turned off mirrors nothing: what the app copied for it goes.
      const names = mirrorDir(parts[part] ? src : path.join(configDir, '.ccd-none'), dst, previous);
      manifest.entries[part] = names;
      if (sig) manifest.signatures[part] = sig;
      else delete manifest.signatures[part];
      if (names.length) result.copied.push(labelOf(part));
    } catch (err) {
      fail(`${labelOf(part)}: could not copy ${rel} (${err.message})`);
    }
  }

  setAsideOldPluginLists(configDir, defaultDir, result);
  // Loaded live, never written: listed as synced, but not counted when deciding whether the sync worked.
  const live = [];
  if (parts.plugins && enabledPlugins(defaultDir).length) live.push(labelOf('plugins'));

  if (mode === 'manual') {
    if (parts.mcp) {
      const servers = mcpServersOf(home);
      if (servers) {
        try {
          writeJson(path.join(configDir, MCP_FILE), { mcpServers: servers }, { mode: 0o600, indent: 2 });
          result.copied.push(labelOf('mcp'));
        } catch (err) {
          fail(`${labelOf('mcp')}: could not write ${MCP_FILE} (${err.message})`);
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
          if (parts.settings) result.copied.push(labelOf('settings'));
        } catch (err) {
          fail(`${labelOf('settings')}: could not write ${SETTINGS_FILE} (${err.message})`);
        }
      } else if (parts.settings) {
        result.warnings.push('Settings: could not read ~/.claude/settings.json.');
      }
    }
  } else {
    if (parts.mcp) live.push(labelOf('mcp'));
    if (parts.settings) live.push(labelOf('settings'));
  }

  try {
    writeJson(path.join(configDir, MANIFEST_FILE), manifest, { indent: 2 });
  } catch (err) {
    fail(`Could not write ${MANIFEST_FILE} (${err.message})`);
  }
  if (failed && !result.copied.length) result.ok = false;
  if (result.ok) result.copied.push(...live);
  return result;
}

/* --------------------------------- loading -------------------------------- */

/** A manual snapshot file, only when the last recorded sync wrote it: an older one may hold what you have since turned off. */
function freshSnapshot(configDir, file, lastSyncedAt) {
  const full = path.join(configDir, file);
  try {
    if (!lastSyncedAt || fs.statSync(full).mtimeMs < lastSyncedAt - CLOCK_SLACK_MS) return null;
  } catch {
    return null;
  }
  return readJson(full, null);
}

/**
 * What a chat start hands the SDK for this provider: `settings` (merged into
 * the SDK's `settings` option), `mcpServers` and `plugins`. Live from
 * ~/.claude in auto mode; in manual mode, the last recorded sync's snapshots,
 * and nothing before the first sync. Writes nothing.
 * @param {{ mode: string, parts: Record<string, boolean>, lastSyncedAt: number|null }} options
 * @returns {{ settings: object, mcpServers: object, plugins: { type: 'local', path: string }[], warnings: string[] }}
 */
function loadSetup(configDir, { mode, parts, lastSyncedAt }, { defaultDir = path.join(os.homedir(), '.claude'), home = os.homedir() } = {}) {
  const out = { settings: {}, mcpServers: {}, plugins: [], warnings: [] };
  if (mode === 'auto') {
    if (parts.settings || parts.plugins) out.settings = settingsSnapshot(defaultDir, parts) || {};
    if (parts.mcp) {
      const servers = mcpServersOf(home);
      if (servers) out.mcpServers = { ...servers };
      else out.warnings.push('MCP servers: could not read ~/.claude.json.');
    }
  } else {
    if (!lastSyncedAt) return out;
    if (parts.settings || parts.plugins) {
      const snapshot = freshSnapshot(configDir, SETTINGS_FILE, lastSyncedAt);
      if (snapshot && typeof snapshot === 'object') out.settings = pickSettings(snapshot, parts);
    }
    if (parts.mcp) {
      const servers = freshSnapshot(configDir, MCP_FILE, lastSyncedAt)?.mcpServers;
      if (servers && typeof servers === 'object') out.mcpServers = { ...servers };
    }
  }
  if (parts.plugins) out.plugins = enabledPlugins(defaultDir);
  return out;
}

/**
 * What this chat runs without, for a one-time notice: your instructions when
 * the provider's folder has no CLAUDE.md, your settings when none were loaded
 * and the folder has no settings.json of its own.
 * @returns {string[]} labels, empty when nothing is missing
 */
function missingSetup(configDir, loaded) {
  const missing = [];
  if (!fs.existsSync(path.join(configDir, 'CLAUDE.md'))) missing.push('instructions (CLAUDE.md)');
  const hasSettings = Object.keys(loaded.settings || {}).length || fs.existsSync(path.join(configDir, 'settings.json'));
  if (!hasSettings) missing.push('settings');
  return missing;
}

/** One line for a banner: what a sync did. */
function describeResult(name, result) {
  if (!result.ok) return `${name}: ${result.warnings[0] || 'nothing synced.'}`;
  const what = result.copied.length ? result.copied.join(', ') : 'nothing (none of the chosen parts exist in ~/.claude)';
  return `${name}: synced ${what}.`;
}

module.exports = {
  PARTS,
  MODES,
  optionsOf,
  cleanOptions,
  syncSetup,
  loadSetup,
  missingSetup,
  enabledPlugins,
  importLine,
  describeResult,
  landsIn,
  ROUTING_ENV,
  BLOCKED_ENV,
};
