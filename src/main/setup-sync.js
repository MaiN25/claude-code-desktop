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
 * Copied folders mirror ~/.claude (folder-mirror.js): an entry the app
 * copied before and you have since deleted goes from the provider too. An
 * entry only the provider has is never touched. Plugins are never copied:
 * their installed copies are loaded from ~/.claude/plugins by path, read only.
 *
 * Never carried over: credentials, the account file, history, live sessions,
 * the model, and any env variable that routes requests or picks a provider.
 * Never written: the default folder itself, or any place that resolves into it
 * (a provider's `skills` folder linked to ~/.claude/skills, for example).
 */

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./json-file');
const { isInside, samePath } = require('./platform');
const { ROUTING_ENV } = require('./provider-routing');
const { signatureOf, stillThere, mirrorDir } = require('./folder-mirror');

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
  settings: ['permissions', 'hooks', 'statusLine', 'outputStyle', 'env', 'attribution', 'includeCoAuthoredBy', 'sandbox', 'disableAllHooks'],
};

/** Whether an env variable is never carried over in settings: the routing ones, and any cloud credentials. */
const blockedEnv = (key) => ROUTING_ENV.test(key) || /^(AWS_|GOOGLE_|VERTEX_)/i.test(key);

/** Snapshot files a manual sync writes into the provider's folder. */
const MCP_FILE = 'shared-mcp.json';
const SETTINGS_FILE = 'shared-settings.json';
/** What the app put in the provider's folder, so a later sync can tell its own copies from yours. */
const MANIFEST_FILE = '.ccd-sync.json';
/** Plugin lists older versions copied: they point into ~/.claude/plugins. */
const OLD_PLUGIN_LISTS = ['installed_plugins.json', 'known_marketplaces.json'];

/** A snapshot file counts as the last sync's when written at most this long before it was recorded. */
const CLOCK_SLACK_MS = 2000;

const labelOf = (id) => PARTS.find((p) => p.id === id).label;
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Sync choices, cleaned: known parts and modes only. From the editor, with
 * the time of the provider's last sync, or as stored.
 * @returns {{ mode: 'manual'|'auto', parts: Record<string, boolean>, lastSyncedAt: number|null }}
 */
function cleanOptions(input, lastSyncedAt) {
  return {
    mode: MODES.includes(input.mode) ? input.mode : 'manual',
    parts: Object.fromEntries(PARTS.map((p) => [p.id, Boolean(input.parts?.[p.id])])),
    lastSyncedAt: lastSyncedAt || null,
  };
}

/**
 * A provider's sync choices. Providers saved before parts existed had one
 * switch, `shareConnectors`: on, they move to live loading of every part; set
 * off, to snapshots of every part, loaded only once you sync.
 */
function optionsOf(provider) {
  const { sync } = provider;
  if (sync && typeof sync === 'object') return cleanOptions(sync, sync.lastSyncedAt);
  const every = Object.fromEntries(PARTS.map((p) => [p.id, true]));
  return { mode: provider.shareConnectors ? 'auto' : 'manual', parts: every, lastSyncedAt: null };
}

/** The line a provider's CLAUDE.md holds to read yours live. `~`, not a home path: the CLI's import ends at a space. */
const IMPORT_LINE = '@~/.claude/CLAUDE.md';
const importLine = () => IMPORT_LINE;

/** The absolute-path line older versions wrote: still the app's own. Forward slashes, as Claude Code reads imports. */
const oldImportLine = (defaultDir) => `@${path.join(defaultDir, 'CLAUDE.md').split(path.sep).join('/')}`;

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
    out.env = Object.fromEntries(Object.entries(out.env).filter(([k]) => !blockedEnv(k)));
    if (!Object.keys(out.env).length) delete out.env;
  }
  return out;
}

/** Your user-level MCP servers from ~/.claude.json: the servers only, never the account. Null when it cannot be read. */
function mcpServersOf(home, cwd) {
  const main = readJson(path.join(home, '.claude.json'), null);
  if (!main || typeof main !== 'object') return null;
  const user = main.mcpServers && typeof main.mcpServers === 'object' ? main.mcpServers : {};
  if (!cwd) return user;
  // Local scope: the entry for the chat's folder, which outranks a user server of the same name.
  const projects = main.projects && typeof main.projects === 'object' ? main.projects : {};
  const key = Object.keys(projects).find((p) => samePath(p, cwd));
  const local = key && projects[key]?.mcpServers;
  return local && typeof local === 'object' ? { ...user, ...local } : user;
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

/** `.ccd-sync.json`: the CLAUDE.md hash, and each folder's copied names and source signature, from the last sync. */
function readManifest(configDir) {
  const m = readJson(path.join(configDir, MANIFEST_FILE), null);
  return m && typeof m === 'object' ? { entries: {}, signatures: {}, ...m } : { entries: {}, signatures: {} };
}

/** Whether `dst` is a symbolic link, or resolves to the same file as `src`: writing it would write yours. */
function isLinkToSource(dst, src) {
  try {
    if (fs.lstatSync(dst).isSymbolicLink()) return true;
    return fs.realpathSync(dst) === fs.realpathSync(src);
  } catch {
    return false;
  }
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
  const line = importLine();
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
    current.trim() === oldImportLine(defaultDir) ||
    (manifest.instructions && hash(current) === manifest.instructions) ||
    (source !== null && current === source);
  if (isLinkToSource(dst, src)) {
    if (on) result.warnings.push(`Instructions: ${dst} is a link to your own file, so it was left as it is and ~/.claude/CLAUDE.md is not loaded there.`);
    return;
  }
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
  if (current !== text) {
    // Temp file then rename: replaces the path itself, never writes through whatever sits there.
    const tmp = `${dst}.ccd-tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, dst);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
  manifest.instructions = hash(text);
  result.copied.push(labelOf('instructions'));
}

/** Plugin lists an older version copied into the provider: they let its CLI write into ~/.claude/plugins. Set aside, never deleted. */
function setAsideOldPluginLists(configDir, defaultDir, result) {
  const dir = path.join(configDir, 'plugins');
  if (!fs.existsSync(dir) || isInside(dir, defaultDir)) return;
  const pointsIn = (value) =>
    typeof value === 'string' ? path.isAbsolute(value) && isInside(value, defaultDir) : value && typeof value === 'object' && Object.values(value).some(pointsIn);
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
 * Mirror one part's folder (skills, agents, …) into the provider's folder,
 * skipping it when its source is unchanged since the last sync and every
 * entry copied then is still there. A part turned off mirrors nothing, so
 * what the app copied for it goes.
 */
function mirrorPart(part, configDir, defaultDir, on, manifest, result, fail) {
  const rel = FOLDERS[part];
  const src = path.join(defaultDir, rel);
  const dst = path.join(configDir, rel);
  const previous = Array.isArray(manifest.entries[part]) ? manifest.entries[part] : [];
  if (!on && !previous.length) return;
  if (isInside(dst, defaultDir)) {
    if (on) result.skipped.push(`${labelOf(part)}: ${rel} already points at your default folder`);
    return;
  }
  const sig = on ? signatureOf(src) : null;
  if (sig && sig === manifest.signatures[part] && stillThere(dst, previous)) {
    if (previous.length) result.copied.push(labelOf(part));
    return;
  }
  try {
    const names = mirrorDir(on ? src : path.join(configDir, '.ccd-none'), dst, previous);
    manifest.entries[part] = names;
    if (sig) manifest.signatures[part] = sig;
    else delete manifest.signatures[part];
    if (names.length) result.copied.push(labelOf(part));
  } catch (err) {
    fail(`${labelOf(part)}: could not copy ${rel} (${err.message})`);
  }
}

/** Delete a snapshot file the app wrote: it can hold tokens, so it must not outlive the choice that made it. */
function removeSnapshot(configDir, file) {
  try {
    fs.rmSync(path.join(configDir, file), { force: true });
  } catch {
    // Left in place: a chat ignores a snapshot whose part is off.
  }
}

/** A manual sync's snapshots of your MCP servers and settings. Mode 600: env, hooks and server entries can carry tokens. */
function writeSnapshots(configDir, defaultDir, home, parts, result, fail) {
  if (!parts.mcp) removeSnapshot(configDir, MCP_FILE);
  if (!parts.settings && !parts.plugins) removeSnapshot(configDir, SETTINGS_FILE);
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
  if (!parts.settings && !parts.plugins) return;
  const snapshot = settingsSnapshot(defaultDir, parts);
  if (snapshot) {
    try {
      writeJson(path.join(configDir, SETTINGS_FILE), snapshot, { mode: 0o600, indent: 2 });
      if (parts.settings) result.copied.push(labelOf('settings'));
    } catch (err) {
      fail(`${labelOf('settings')}: could not write ${SETTINGS_FILE} (${err.message})`);
    }
  } else if (parts.settings) {
    result.warnings.push('Settings: could not read ~/.claude/settings.json.');
  }
}

/** The parts loaded live, never written: listed as synced, but not counted when deciding whether the sync worked. */
function liveLabels(defaultDir, parts, mode) {
  const live = [];
  if (parts.plugins && enabledPlugins(defaultDir).length) live.push(labelOf('plugins'));
  if (mode !== 'manual') {
    if (parts.mcp) live.push(labelOf('mcp'));
    if (parts.settings) live.push(labelOf('settings'));
  }
  return live;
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
 * @param {{ defaultDir: string, home: string, mode?: 'manual'|'auto' }} where
 * @returns {{ ok: boolean, copied: string[], skipped: string[], warnings: string[], at: number }}
 */
function syncSetup(configDir, parts, { defaultDir, home, mode = 'manual' }) {
  const result = { ok: true, copied: [], skipped: [], warnings: [], at: Date.now() };
  if (!configDir || isInside(configDir, defaultDir) || isInside(defaultDir, configDir)) {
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
  for (const part of Object.keys(FOLDERS)) mirrorPart(part, configDir, defaultDir, Boolean(parts[part]), manifest, result, fail);
  setAsideOldPluginLists(configDir, defaultDir, result);
  const live = liveLabels(defaultDir, parts, mode);
  if (mode === 'manual') {
    writeSnapshots(configDir, defaultDir, home, parts, result, fail);
  } else {
    // Live mode reads ~/.claude itself: snapshots from an earlier manual sync would only linger.
    removeSnapshot(configDir, MCP_FILE);
    removeSnapshot(configDir, SETTINGS_FILE);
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
function loadSetup(configDir, { mode, parts, lastSyncedAt }, { defaultDir, home, cwd }) {
  const out = { settings: {}, mcpServers: {}, plugins: [], warnings: [] };
  if (mode === 'auto') {
    if (parts.settings || parts.plugins) out.settings = settingsSnapshot(defaultDir, parts) || {};
    if (parts.mcp) {
      const servers = mcpServersOf(home, cwd);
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

/**
 * The chosen parts of a manual provider whose source in ~/.claude differs from
 * what the last sync copied, by label. Compared by content, so only labels
 * leave this module, never a value. Empty before the first sync.
 * @returns {string[]}
 */
function changedSinceSync(configDir, { mode, parts, lastSyncedAt }, { defaultDir, home }) {
  if (mode !== 'manual' || !lastSyncedAt) return [];
  const changed = [];
  const manifest = readManifest(configDir);
  if (parts.instructions) {
    let source = null;
    try {
      source = fs.readFileSync(path.join(defaultDir, 'CLAUDE.md'), 'utf8');
    } catch {
      // No CLAUDE.md of yours.
    }
    if (source !== null && hash(source) !== manifest.instructions) changed.push(labelOf('instructions'));
  }
  for (const part of Object.keys(FOLDERS)) {
    if (!parts[part] || isInside(path.join(configDir, FOLDERS[part]), defaultDir)) continue;
    const sig = signatureOf(path.join(defaultDir, FOLDERS[part]));
    const had = Array.isArray(manifest.entries[part]) && manifest.entries[part].length;
    if (sig !== manifest.signatures[part] && (had || fs.existsSync(path.join(defaultDir, FOLDERS[part])))) changed.push(labelOf(part));
  }
  if (parts.mcp) {
    const now = mcpServersOf(home);
    const was = readJson(path.join(configDir, MCP_FILE), null)?.mcpServers;
    if (now && !isDeepStrictEqual(now, was)) changed.push(labelOf('mcp'));
  }
  if (parts.settings || parts.plugins) {
    const now = settingsSnapshot(defaultDir, parts);
    const was = readJson(path.join(configDir, SETTINGS_FILE), null);
    if (now && !isDeepStrictEqual(now, was)) changed.push(labelOf('settings'));
  }
  return changed;
}

/** One line for a banner: what a sync did. */
function describeResult(name, result) {
  if (!result.ok) return `${name}: ${result.warnings[0] || 'nothing synced.'}`;
  const what = result.copied.length ? result.copied.join(', ') : 'nothing (none of the chosen parts exist in ~/.claude)';
  return `${name}: synced ${what}.`;
}

module.exports = {
  PARTS,
  optionsOf,
  cleanOptions,
  syncSetup,
  loadSetup,
  changedSinceSync,
  missingSetup,
  enabledPlugins,
  importLine,
  describeResult,
  blockedEnv,
};
