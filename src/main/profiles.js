'use strict';
/**
 * Providers: where a chat's requests go, and with which credentials.
 *
 * This module turns a stored provider (profiles-store.js) into what a chat
 * start needs: the CLI's environment, built from a clean one
 * (provider-routing.js strips inherited routing variables and refuses
 * settings that reroute), and your setup from ~/.claude for a provider with
 * its own CLAUDE_CONFIG_DIR, live at each chat start or as a copy you sync
 * (setup-sync.js).
 *
 * Each provider can keep its own config folder, so its history and login stay
 * apart. Secrets are decrypted here, in the main process, and go only into
 * the child's environment: they never reach the renderer.
 */

const setupSync = require('./setup-sync');
const { strippedEnv, routingIn } = require('./provider-routing');
const store = require('./profiles-store');

const { ProfileError, DEFAULT_CONFIG_DIR, HOME, TYPES, getProvider, configDirOf, isDefaultDir } = store;

/* --------------------------------- env --------------------------------- */

/**
 * The provider's own variables over a stripped copy of this process's env.
 * With `check`, a secret is only asked whether it is set: the health check
 * runs on every providers list, without decrypting a secret or calling
 * `security` for each one.
 */
function providerEnv(provider, configDir, check) {
  const f = provider.fields || {};
  const env = strippedEnv(process.env, provider.type);
  if (!isDefaultDir(configDir)) env.CLAUDE_CONFIG_DIR = configDir;

  const need = (value, what) => {
    if (!value) throw new ProfileError(`${provider.label}: ${what} is not set.`, { remedy: 'Open Providers… to finish setting it up.' });
    return value;
  };
  const secret = () => (check ? (provider.secret || provider.keychainItem ? 'set' : '') : store.secretOf(provider));

  switch (provider.type) {
    case 'claude-ai':
      break;
    case 'api-key':
      env.ANTHROPIC_API_KEY = need(secret(), 'the API key');
      break;
    case 'bedrock':
      env.CLAUDE_CODE_USE_BEDROCK = '1';
      env.AWS_REGION = need(f.region, 'the AWS region');
      if (f.awsProfile) env.AWS_PROFILE = f.awsProfile;
      break;
    case 'vertex':
      env.CLAUDE_CODE_USE_VERTEX = '1';
      env.CLOUD_ML_REGION = need(f.region, 'the region');
      env.ANTHROPIC_VERTEX_PROJECT_ID = need(f.projectId, 'the project id');
      break;
    case 'gateway':
      env.ANTHROPIC_BASE_URL = need(f.baseUrl, 'the base URL');
      env.ANTHROPIC_AUTH_TOKEN = need(secret(), 'the token');
      if (f.headers) env.ANTHROPIC_CUSTOM_HEADERS = f.headers;
      if (f.disableBetas) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
      break;
    default:
      throw new ProfileError(`${provider.label}: unknown provider type "${provider.type}".`);
  }
  if (f.model) env.ANTHROPIC_MODEL = f.model;
  if (f.opusModel) env.ANTHROPIC_DEFAULT_OPUS_MODEL = f.opusModel;
  if (f.sonnetModel) env.ANTHROPIC_DEFAULT_SONNET_MODEL = f.sonnetModel;
  if (f.haikuModel) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = f.haikuModel;
  return env;
}

/** Throws when settings would reroute the chat; returns the warnings for settings that only might. */
function refuseRerouting(provider, configDir, env, cwd) {
  const routing = routingIn(provider.type, configDir, env, cwd);
  if (routing.refuse.length) {
    const what = provider.type === 'claude-ai' ? 'your login' : TYPES[provider.type]?.secret ? 'its key' : 'its requests';
    throw new ProfileError(`${provider.label}: settings would send ${what} somewhere else: ${routing.refuse.join(', ')}.`, {
      remedy: 'Remove those entries from the settings files named, then try again.',
    });
  }
  return routing.warn.map((at) => `${provider.label}: this folder's settings set ${at}; requests go through it.`);
}

/* --------------------------- your setup, synced --------------------------- */

/** Auto-sync times are written to providers.json at most this often per provider. */
const RECORD_EVERY_MS = 60_000;
const lastRecorded = new Map();

/** Remember when a provider was last synced. A failed write only loses the time. */
function recordSynced(id, at) {
  lastRecorded.set(id, at);
  try {
    store.updateProvider(id, (p) => ({ ...p, sync: { ...setupSync.optionsOf(p), lastSyncedAt: at } }));
  } catch (err) {
    console.error(`[providers] could not record the sync time for ${id}: ${err.message}`);
  }
}

/** Warnings an automatic sync repeats at every chat start are shown once per app run. */
const shown = new Set();
function once(id, text) {
  const key = `${id}\n${text}`;
  if (shown.has(key)) return false;
  shown.add(key);
  return true;
}

/**
 * A one-time notice when a chat on a provider with its own folder runs
 * without your instructions or settings. Shown again only when what is
 * missing changes. A failed write only means it may show again.
 */
function missingNotice(provider, configDir, loaded, mode) {
  const missing = setupSync.missingSetup(configDir, loaded);
  const key = missing.join(',');
  if (!missing.length || provider.setupNotice === key) return null;
  try {
    store.updateProvider(provider.id, (p) => ({ ...p, setupNotice: key }));
  } catch (err) {
    console.error(`[providers] could not record the setup notice for ${provider.id}: ${err.message}`);
  }
  const fix =
    mode === 'auto'
      ? 'Turn those parts on in Providers… to load them from ~/.claude.'
      : 'Choose Sync now in Providers…, or switch it to load live from ~/.claude.';
  return `${provider.label} has its own folder, and this chat runs without your ${missing.join(' and ')}. ${fix}`;
}

/**
 * Your setup from ~/.claude for a provider with its own folder. Live: the
 * settings, MCP servers and plugins are read now and passed in memory, and
 * the copied folders are brought up to date (unless `sync` is false).
 * Manual: what the last recorded sync wrote.
 */
function ownSetup(provider, configDir, sync, cwd) {
  const options = setupSync.optionsOf(provider);
  const where = { defaultDir: DEFAULT_CONFIG_DIR, home: HOME, cwd };
  const warnings = [];
  const warnOnce = (text) => {
    if (once(provider.id, text)) warnings.push(`${provider.label}: ${text}`);
  };
  if (options.mode === 'auto' && sync) {
    const result = setupSync.syncSetup(configDir, options.parts, { ...where, mode: 'auto' });
    result.warnings.forEach(warnOnce);
    const last = Math.max(options.lastSyncedAt || 0, lastRecorded.get(provider.id) || 0);
    if (result.ok && result.at - last >= RECORD_EVERY_MS) recordSynced(provider.id, result.at);
  }
  const loaded = setupSync.loadSetup(configDir, options, where);
  loaded.warnings.forEach(warnOnce);
  if (sync) {
    const notice = missingNotice(provider, configDir, loaded, options.mode);
    if (notice) warnings.push(notice);
  }
  return { settings: loaded.settings, mcpServers: loaded.mcpServers, plugins: loaded.plugins, warnings };
}

/* ------------------------------- resolve ------------------------------- */

/**
 * Build the child env and CLI flags for a provider. Throws ProfileError with a
 * remedy when it cannot run. `check` only validates: no files are written.
 * `sync: false` builds everything but writes nothing, even for a provider
 * that loads live: for helper runs that load no setup. `cwd`, the chat's
 * working folder, adds its project settings to the reroute check.
 * `settings`, `mcpServers` and `plugins` are your setup for the SDK options
 * of the same names; `extraArgs` stays empty.
 */
function resolveProfile(id, { check = false, sync = true, cwd = null } = {}) {
  const provider = getProvider(id);
  if (!provider) throw new ProfileError(`Unknown provider "${id}".`, { remedy: 'Open Providers… to set it up.' });
  const configDir = configDirOf(provider);
  const profile = { id: provider.id, label: provider.label, configDir };
  const env = providerEnv(provider, configDir, check);
  const routeWarnings = refuseRerouting(provider, configDir, env, cwd);

  if (check) return { profile, env: {}, extraArgs: {}, settings: {}, mcpServers: {}, plugins: [], warnings: [] };
  if (isDefaultDir(configDir)) return { profile, env, extraArgs: {}, settings: {}, mcpServers: {}, plugins: [], warnings: routeWarnings };
  const setup = ownSetup(provider, configDir, sync, cwd);
  return { profile, env, extraArgs: {}, ...setup, warnings: [...routeWarnings, ...setup.warnings] };
}

/**
 * The model name to send for a tier ('opus' | 'sonnet' | 'haiku') on a
 * provider. Gateways and clouds name models their own way (a prefix, a
 * version suffix), so a tier maps to the provider's own name when one is set,
 * else to its default model, else stays the alias the CLI understands.
 */
function modelFor(id, tier) {
  const provider = getProvider(id);
  const named = provider?.fields?.[`${tier}Model`];
  if (named) return named;
  // A gateway names its own models: the bare alias may not exist there.
  return provider?.type === 'gateway' ? null : tier;
}

/** Which providers can run right now, for the picker. No secrets in the result. */
function profileHealth() {
  return store.listProfiles().map((p) => {
    try {
      resolveProfile(p.id, { check: true });
      return { ...p, ok: true };
    } catch (err) {
      return { ...p, ok: false, reason: err.message, remedy: err.remedy };
    }
  });
}

/**
 * Copy the chosen parts of ~/.claude into a provider's own folder now, and
 * remember when. Providers on the default folder have nothing to sync.
 * @returns {{ ok: boolean, copied: string[], skipped: string[], warnings: string[], at: number, label: string }}
 */
function syncProvider(id) {
  const provider = getProvider(id);
  if (!provider) throw new ProfileError(`Unknown provider "${id}".`);
  const { mode, parts } = setupSync.optionsOf(provider);
  const result = setupSync.syncSetup(configDirOf(provider), parts, { defaultDir: DEFAULT_CONFIG_DIR, home: HOME, mode });
  if (result.ok) recordSynced(id, result.at);
  return { ...result, label: provider.label };
}

/** Providers with a folder of their own: the ones a sync applies to. */
const syncableProviders = () => store.listProfiles().filter((p) => !isDefaultDir(p.configDir));

module.exports = {
  resolveProfile,
  modelFor,
  profileHealth,
  syncProvider,
  syncableProviders,
};
