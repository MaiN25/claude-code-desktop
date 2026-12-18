'use strict';
/**
 * IPC for the Permissions sheet: list the permission rules a provider and a
 * folder get, and add or remove a rule or set the default mode in the user
 * or folder-local settings.json (permissions.js does the file work).
 *
 * A target is a provider id, or `~` for ~/.claude itself, as in the MCP
 * Servers and Plugins sheet. Running Claude Code processes watch their
 * settings files and pick a change up on their own; chats of providers that
 * load ~/.claude's settings live get the new rules through
 * `applyFlagSettings`, since theirs came in as flag settings.
 */

const os = require('node:os');
const path = require('node:path');
const profiles = require('../profiles');
const setupSync = require('../setup-sync');
const sessions = require('../sessions');
const perms = require('../permissions');
const { samePath } = require('../platform');
const { handle } = require('./common');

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
  if (!id || id === DEFAULT_TARGET) return { id: DEFAULT_TARGET, label: '~/.claude', configDir: DEFAULT_DIR, provider: null };
  if (typeof id !== 'string') throw new perms.PermissionsError('Pick a provider.');
  const provider = profiles.getProvider(id);
  if (!provider) throw new perms.PermissionsError(`Unknown provider "${id}".`);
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
async function refreshChats(conversations, target, scope, cwd, permissions) {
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
      await query.applyFlagSettings({ permissions: Object.keys(permissions).length ? permissions : null });
      refreshed += 1;
    } catch (err) {
      const note = `An open chat could not take the change: ${String(err?.message || err).slice(0, 200)}`;
      if (!notes.includes(note)) notes.push(note);
    }
  }
  if (reading) notes.push(`${reading === 1 ? 'The open chat reads' : `${reading} open chats read`} the file again on their own.`);
  return { refreshed, notes };
}

/** A handler whose PermissionsError comes back as a plain failure. */
const answered = (fn) => async (payload) => {
  try {
    return { ok: true, ...(await fn(payload)) };
  } catch (err) {
    if (!(err instanceof perms.PermissionsError)) throw err;
    return { ok: false, error: err.message };
  }
};

function register({ conversations }) {
  handle('permissions:list', answered((payload) => listing(conversations, payload)));

  handle('permissions:change', answered(async (payload) => {
    const target = targetOf(payload.profileId);
    const scope = perms.checkScope(payload.scope);
    const cwd = folderOf(payload.cwd);
    const file = perms.settingsPath(scope, { configDir: target.configDir, cwd });
    const change = { op: payload.op, list: payload.list, rule: payload.rule, mode: payload.mode };
    const written = perms.writeChange(file, change, payload.base);
    const refresh = await refreshChats(conversations, target, scope, cwd, written.permissions);
    const fresh = await listing(conversations, payload);
    return { ...fresh, ...refresh };
  }));
}

module.exports = { register, targetOf, sharesSettingsLive };
