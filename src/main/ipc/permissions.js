'use strict';
/**
 * IPC for the Permissions sheet: list the permission rules a provider and a
 * folder get, and add or remove a rule or set the default mode in the user
 * or folder-local settings.json (permissions.js does the file work).
 *
 * Also the Claude Code settings sheet: set one of a short list of settings
 * (permissions.SETTING_KEYS) in the target's user settings.json, and list
 * the effective settings with their source file, secrets masked here.
 *
 * A target is a provider id, or `~` for ~/.claude itself, as in the MCP
 * Servers and Plugins sheet. Running Claude Code processes watch their
 * settings files and pick a change up on their own; chats of providers that
 * load ~/.claude's settings live get the new rules through
 * `applyFlagSettings`, since theirs came in as flag settings.
 */

const os = require('node:os');
const path = require('node:path');
const profiles = require('../profiles-store');
const setupSync = require('../setup-sync');
const sessions = require('../sessions');
const perms = require('../permissions');
const { samePath } = require('../platform');
const { handle, providerOfTarget } = require('./common');

const DEFAULT_TARGET = '~';
const DEFAULT_DIR = path.join(os.homedir(), '.claude');
const LIVE_TIMEOUT_MS = 5000;

/** Whether a provider loads ~/.claude's settings live (they reach its chats as flag settings). */
function sharesSettingsLive(provider) {
  if (!provider || profiles.isDefaultDir(profiles.configDirOf(provider))) return false;
  const o = setupSync.optionsOf(provider);
  return o.mode === 'auto' && Boolean(o.parts.settings);
}

/** `{ id, label, configDir, provider }` for a target id. */
function targetOf(id) {
  const provider = providerOfTarget(id);
  if (!provider) return { id: DEFAULT_TARGET, label: '~/.claude', configDir: DEFAULT_DIR, provider: null };
  return { id, label: provider.label, configDir: profiles.configDirOf(provider), provider };
}

/** The `permissions` a provider with its own folder takes from ~/.claude (live or its last sync), or null. */
function sharedPermissions(target) {
  if (!target.provider || profiles.isDefaultDir(target.configDir)) return null;
  const options = setupSync.optionsOf(target.provider);
  if (!options.parts.settings) return null;
  try {
    const loaded = setupSync.loadSetup(target.configDir, options, { defaultDir: DEFAULT_DIR, home: os.homedir() });
    const p = loaded.settings?.permissions;
    return p && typeof p === 'object' ? p : null;
  } catch {
    return null;
  }
}

/** A folder the renderer sent, if it is one. */
const folderOf = (cwd) => (typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null);

/** The project, managed and flag sources from the SDK, or a note when they could not be read. */
async function resolvedSources(target, cwd) {
  try {
    const result = await sessions.withConfigDir(target.configDir, async (sdk) => {
      if (typeof sdk.resolveSettings !== 'function') return null;
      return sdk.resolveSettings({ cwd: cwd || os.homedir(), settingSources: cwd ? ['project'] : [] });
    });
    if (!result) return { sources: [], note: 'This Claude Code cannot list project and managed rules.' };
    return { sources: result.sources || [] };
  } catch (err) {
    return { sources: [], note: `Project and managed rules could not be read: ${String(err?.message || err).slice(0, 200)}` };
  }
}

/** A running chat's own view, when it is on this target and folder: descriptions and session rules. */
async function liveRules(conversations, conversationId, target, cwd) {
  const conversation = conversationId ? conversations.get(conversationId) : null;
  const query = conversation?.query;
  if (!query || typeof query.listPermissionRules !== 'function') return null;
  const provider = profiles.getProvider(conversation.profileId);
  if (!provider || !samePath(profiles.configDirOf(provider), target.configDir)) return null;
  if (!cwd || !samePath(conversation.cwd, cwd)) return null;
  let timer;
  try {
    const answer = await Promise.race([
      query.listPermissionRules(),
      new Promise((resolve) => (timer = setTimeout(() => resolve(null), LIVE_TIMEOUT_MS))),
    ]);
    return answer?.state || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Everything the sheet shows for a target and folder. */
async function listing(conversations, { profileId, cwd: rawCwd, conversationId }) {
  const target = targetOf(profileId);
  const cwd = folderOf(rawCwd);
  const user = perms.readSettingsFile(perms.settingsPath('user', target));
  const local = cwd ? perms.readSettingsFile(perms.settingsPath('local', { cwd })) : null;
  const shared = sharedPermissions(target);
  const [resolved, live] = await Promise.all([resolvedSources(target, cwd), liveRules(conversations, conversationId, target, cwd)]);
  const out = perms.collect({ user, local, resolved: resolved.sources, shared, live });
  const notes = [];
  if (resolved.note) notes.push(resolved.note);
  if (live?.managedOnly) notes.push('Your organization allows only its own rules: rules from other files are listed but not applied.');
  return {
    target: { id: target.id, label: target.label, configDir: target.configDir, sharesLive: sharesSettingsLive(target.provider), shared: Boolean(shared) },
    cwd,
    attached: Boolean(live),
    modeChoices: perms.MODES,
    ...out,
    notes,
  };
}

/**
 * After a change, bring running chats along where the SDK allows it. Chats
 * reading the changed file need nothing: Claude Code watches it. Chats of
 * providers that load ~/.claude's settings live had them as flag settings,
 * so a change to ~/.claude goes to them through applyFlagSettings.
 */
async function refreshChats(conversations, target, scope, cwd, flagSettings) {
  let refreshed = 0;
  let reading = 0;
  const notes = [];
  for (const conversation of conversations.values()) {
    const provider = profiles.getProvider(conversation.profileId);
    if (!provider) continue;
    const dir = profiles.configDirOf(provider);
    const readsFile = scope === 'user' ? samePath(dir, target.configDir) : samePath(conversation.cwd, cwd);
    if (readsFile) {
      reading += 1;
      continue;
    }
    if (scope !== 'user' || !samePath(target.configDir, DEFAULT_DIR) || !sharesSettingsLive(provider)) continue;
    const query = conversation.query;
    if (!query || typeof query.applyFlagSettings !== 'function') continue;
    try {
      await query.applyFlagSettings(flagSettings);
      refreshed += 1;
    } catch (err) {
      const note = `An open chat could not take the change: ${String(err?.message || err).slice(0, 200)}`;
      if (!notes.includes(note)) notes.push(note);
    }
  }
  if (reading) notes.push(`${reading === 1 ? 'The open chat reads' : `${reading} open chats read`} the file again on their own.`);
  return { refreshed, notes };
}

/** resolveSettings for a target and folder, or a note when it could not run. */
async function resolvedAll(target, cwd) {
  try {
    const result = await sessions.withConfigDir(target.configDir, async (sdk) => {
      if (typeof sdk.resolveSettings !== 'function') return null;
      return sdk.resolveSettings(cwd ? { cwd } : { cwd: os.homedir(), settingSources: ['user'] });
    });
    if (!result) return { result: null, note: 'This Claude Code cannot list effective settings.' };
    return { result };
  } catch (err) {
    return { result: null, note: `Effective settings could not be read: ${String(err?.message || err).slice(0, 200)}` };
  }
}

/** Everything the Claude Code settings sheet shows: the user file's values for the editable keys, and the effective settings, masked. */
async function settingsListing({ profileId, cwd: rawCwd }) {
  const target = targetOf(profileId);
  const cwd = folderOf(rawCwd);
  const user = perms.readSettingsFile(perms.settingsPath('user', target));
  const resolved = await resolvedAll(target, cwd);
  return {
    target: { id: target.id, label: target.label, configDir: target.configDir, sharesLive: sharesSettingsLive(target.provider) },
    cwd,
    file: { path: user.path, exists: user.exists, stamp: user.stamp, ...(user.error ? { error: user.error } : {}) },
    values: perms.editableValues(user.settings),
    effective: perms.effectiveRows(resolved.result),
    notes: resolved.note ? [resolved.note] : [],
  };
}

/** A handler whose answer is `ok: true` and its result. A throw is answered by `handle`. */
const answered = (fn) => async (payload) => ({ ok: true, ...(await fn(payload)) });

function register({ conversations }) {
  handle('permissions:list', answered((payload) => listing(conversations, payload)));

  handle('permissions:change', answered(async (payload) => {
    const target = targetOf(payload.profileId);
    const scope = perms.checkScope(payload.scope);
    const cwd = folderOf(payload.cwd);
    const file = perms.settingsPath(scope, { configDir: target.configDir, cwd });
    const change = { op: payload.op, list: payload.list, rule: payload.rule, mode: payload.mode };
    const written = perms.writeChange(file, change, payload.base);
    const p = written.permissions;
    const refresh = await refreshChats(conversations, target, scope, cwd, { permissions: Object.keys(p).length ? p : null });
    const fresh = await listing(conversations, payload);
    return { ...fresh, ...refresh };
  }));

  handle('claude-settings:list', answered((payload) => settingsListing(payload)));

  // User settings only; the key and value are checked in permissions.js, never trusted as sent.
  handle('claude-settings:set', answered(async (payload) => {
    const target = targetOf(payload.profileId);
    const file = perms.settingsPath('user', target);
    const { key } = perms.checkSetting(payload.key, payload.value);
    const written = perms.writeChange(file, { op: 'set', key, value: payload.value }, payload.base);
    const value = key in written.settings ? written.settings[key] : null;
    const refresh = await refreshChats(conversations, target, 'user', null, { [key]: value });
    const fresh = await settingsListing(payload);
    return { ...fresh, ...refresh };
  }));
}

module.exports = { register, targetOf };
