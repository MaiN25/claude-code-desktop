'use strict';
/**
 * Providers: where a chat's requests go, and with which credentials.
 *
 * Any number can be set up, of these kinds:
 *  - claude-ai  the Claude subscription login held by the CLI in its config folder
 *  - api-key    an Anthropic API key
 *  - bedrock    Amazon Bedrock, through an AWS profile or the default chain
 *  - vertex     Google Vertex AI, through gcloud application credentials
 *  - gateway    any Anthropic-compatible endpoint: a base URL, a bearer token,
 *               model names and optional extra headers
 *
 * Providers are data in `providers.json` beside the app's prefs, never code.
 * A secret (API key, gateway token) is either stored encrypted with Electron's
 * safeStorage, whose key lives in the macOS Keychain (DPAPI on Windows), or
 * on macOS read at start time from a Keychain item you name. Secrets never reach the renderer.
 *
 * Each provider can keep its own CLAUDE_CONFIG_DIR, so its history and login
 * stay apart, and can bring your setup from ~/.claude (instructions, skills,
 * plugins, MCP servers, settings), live at each chat start or as a copy you
 * sync: see setup-sync.js.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, cachedJson } = require('./json-file');
const setupSync = require('./setup-sync');
const { dataDir, pathKey, samePath, keychainPassword } = require('./platform');

const HOME = os.homedir();
const DEFAULT_CONFIG_DIR = path.join(HOME, '.claude');

const TYPES = {
  'claude-ai': { label: 'Claude subscription', secret: false },
  'api-key': { label: 'Anthropic API key', secret: true },
  bedrock: { label: 'Amazon Bedrock', secret: false },
  vertex: { label: 'Google Vertex AI', secret: false },
  gateway: { label: 'Custom gateway', secret: true },
};

/**
 * Variables stripped from every child env before a provider sets its own, so
 * one provider's settings in the shell cannot redirect another's requests or
 * put it on another login: everything setup-sync's ROUTING_ENV matches
 * (ANTHROPIC_*, CLAUDE_CODE_USE_*, CLAUDE_CODE_OAUTH_TOKEN, …), plus these.
 */
const APP_SET = new Set([
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  // Cost settings the app sets per chat; a shell value must not override them.
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'MAX_MCP_OUTPUT_TOKENS',
  'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS',
]);

/**
 * Routing variables a cloud provider still takes from the shell: they only
 * shape that cloud's own requests, whose credentials come from the shell's
 * default chain anyway (a Bedrock API key, a private endpoint).
 */
const INHERITS = {
  bedrock: /^(AWS_BEARER_TOKEN_BEDROCK|ANTHROPIC_BEDROCK_BASE_URL|CLAUDE_CODE_SKIP_BEDROCK_AUTH)$/i,
  vertex: /^(ANTHROPIC_VERTEX_BASE_URL|VERTEX_REGION_\w+|CLAUDE_CODE_SKIP_VERTEX_AUTH)$/i,
};

/** The env with every inherited routing variable removed, but those the provider type keeps. */
function strippedEnv(source, type) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const routes = setupSync.ROUTING_ENV.test(key) || APP_SET.has(key.toUpperCase());
    if (!routes || INHERITS[type]?.test(key)) env[key] = value;
  }
  return env;
}

class ProfileError extends Error {
  constructor(message, { remedy } = {}) {
    super(message);
    this.name = 'ProfileError';
    this.remedy = remedy;
  }
}

/* ------------------------------- storage ------------------------------- */

function electron() {
  try {
    const e = require('electron');
    return typeof e === 'object' ? e : null;
  } catch {
    return null;
  }
}

const PROVIDERS_FILE = () => path.join(dataDir(), 'providers.json');

const DEFAULTS = [{ id: 'ai', label: 'claude.ai', type: 'claude-ai', configDir: DEFAULT_CONFIG_DIR, fields: {} }];

/** Written at mode 600: the file holds encrypted secrets and Keychain item names. */
const store = cachedJson(PROVIDERS_FILE, () => DEFAULTS.map((p) => ({ ...p })), {
  valid: (list) => Array.isArray(list) && list.length > 0,
  mode: 0o600,
  indent: 2,
});
const readProviders = () => store.get();
const writeProviders = (list) => store.set(list);

/* ------------------------------- secrets ------------------------------- */

function encryptSecret(text) {
  const safe = electron()?.safeStorage;
  if (!safe?.isEncryptionAvailable()) throw new ProfileError('Secure storage is not available on this computer.');
  return safe.encryptString(text).toString('base64');
}

function decryptSecret(blob) {
  const safe = electron()?.safeStorage;
  if (!blob || !safe?.isEncryptionAvailable()) return '';
  try {
    return safe.decryptString(Buffer.from(blob, 'base64'));
  } catch {
    return '';
  }
}


/** A provider's secret: stored encrypted, else a named Keychain item. */
function secretOf(provider) {
  return decryptSecret(provider.secret) || keychainPassword(provider.keychainItem);
}

/* ------------------------------- sharing ------------------------------- */

/** Provider types whose own secret goes with each request: a login, an API key, a gateway token. */
const SENDS_SECRET = new Set(['claude-ai', 'api-key', 'gateway']);

/** env entries in a settings file that pick the endpoint, the credentials or the backend. */
const ROUTES = new RegExp(
  '^(ANTHROPIC_(\\w+_)?BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_CUSTOM_HEADERS|ANTHROPIC_FOUNDRY_\\w+|' +
    'CLAUDE_CODE_USE_\\w+|CLAUDE_CODE_SKIP_\\w+_AUTH|CLAUDE_CODE_OAUTH_\\w+|AWS_BEARER_TOKEN_BEDROCK)$',
  'i',
);

/**
 * Proxies and extra trusted certificates: normal on a company network, and
 * through an HTTPS proxy the request stays encrypted end to end, so these
 * only warn, and only when a repo sets them, not your own config folder.
 */
const PROXIES = /^(HTTPS?_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS)$/i;

/**
 * Settings that would send this provider's requests, and with them its login
 * or key, somewhere other than where the provider says. Read from the
 * provider's settings.json and, given a working folder, from that folder's
 * .claude/settings.json and settings.local.json, which the CLI also loads and
 * which come with any repo you open. A repo may not reroute any provider; your
 * own settings.json may not reroute one that sends a secret. A value the
 * provider sets itself is no reroute.
 * @returns {{ refuse: string[], warn: string[] }} one "NAME in FILE" per finding
 */
function routingIn(type, configDir, env, cwd) {
  const sources = [{ file: path.join(configDir, 'settings.json'), own: true }];
  if (cwd) for (const name of ['settings.json', 'settings.local.json']) sources.push({ file: path.join(cwd, '.claude', name), own: false });
  const refuse = [];
  const warn = [];
  const seen = new Set();
  for (const { file, own } of sources) {
    // One file twice (a chat in your home folder, on ~/.claude): checked once, as your own.
    const key = pathKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    const settings = readJson(file, null);
    if (!settings || typeof settings !== 'object') continue;
    const strict = !own || SENDS_SECRET.has(type);
    const at = (name) => `${name} in ${file}`;
    if (settings.apiKeyHelper && (!own || type === 'claude-ai')) refuse.push(at('apiKeyHelper'));
    for (const [name, raw] of Object.entries(settings.env && typeof settings.env === 'object' ? settings.env : {})) {
      const value = String(raw);
      if (ROUTES.test(name)) {
        if (strict && env[name] !== value) refuse.push(at(name));
      } else if (!own && /^NODE_TLS_REJECT_UNAUTHORIZED$/i.test(name) && value === '0') {
        refuse.push(at(name));
      } else if (!own && PROXIES.test(name)) {
        warn.push(at(name));
      }
    }
  }
  return { refuse, warn };
}

/* ------------------------------- resolve ------------------------------- */

const configDirOf = (provider) => provider.configDir || DEFAULT_CONFIG_DIR;

/** Whether a folder is ~/.claude, by any name for it (a link, `~/.Claude` on macOS). */
const isDefaultDir = (dir) => samePath(dir, DEFAULT_CONFIG_DIR);

function listProfiles() {
  return readProviders().map((p) => ({
    id: p.id,
    label: p.label,
    type: p.type,
    configDir: configDirOf(p),
  }));
}

function getProvider(id) {
  return readProviders().find((p) => p.id === id) || null;
}

/** A provider's config folder, where its history lives, or null for an unknown id. */
function configDirFor(id) {
  const provider = getProvider(id);
  return provider ? configDirOf(provider) : null;
}

/**
 * The given provider ids, keeping the first of each config folder. Providers
 * that share a folder share one history, so it is listed or counted once.
 * Unknown ids are dropped.
 */
function uniqueByConfigDir(ids) {
  const seen = new Set();
  return ids.filter((id) => {
    const provider = getProvider(id);
    if (!provider) return false;
    const dir = pathKey(configDirOf(provider));
    if (seen.has(dir)) return false;
    seen.add(dir);
    return true;
  });
}

/** Auto-sync times are written to providers.json at most this often per provider. */
const RECORD_EVERY_MS = 60_000;
const lastRecorded = new Map();

/** Remember when a provider was last synced. A failed write only loses the time. */
function recordSynced(id, at) {
  lastRecorded.set(id, at);
  try {
    const list = readProviders().map((p) => (p.id === id ? { ...p, sync: { ...setupSync.optionsOf(p), lastSyncedAt: at } } : p));
    writeProviders(list);
  } catch (err) {
    console.error(`[providers] could not record the sync time for ${id}: ${err.message}`);
  }
}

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
  const f = provider.fields || {};
  const configDir = configDirOf(provider);
  const ownDir = !isDefaultDir(configDir);
  const profile = { id: provider.id, label: provider.label, configDir };

  const env = strippedEnv(process.env, provider.type);
  if (ownDir) env.CLAUDE_CONFIG_DIR = configDir;

  const need = (value, what) => {
    if (!value) throw new ProfileError(`${provider.label}: ${what} is not set.`, { remedy: 'Open Providers… to finish setting it up.' });
    return value;
  };
  // The health check runs on every providers list: it only asks whether a
  // secret is set, without decrypting it or calling `security` for each one.
  const secret = () => (check ? (provider.secret || provider.keychainItem ? 'set' : '') : secretOf(provider));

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

  const routing = routingIn(provider.type, configDir, env, cwd);
  if (routing.refuse.length) {
    const what = provider.type === 'claude-ai' ? 'your login' : TYPES[provider.type]?.secret ? 'its key' : 'its requests';
    throw new ProfileError(`${provider.label}: settings would send ${what} somewhere else: ${routing.refuse.join(', ')}.`, {
      remedy: 'Remove those entries from the settings files named, then try again.',
    });
  }

  if (check) return { profile, env: {}, extraArgs: {}, settings: {}, mcpServers: {}, plugins: [], warnings: [] };

  let settings = {};
  let mcpServers = {};
  let plugins = [];
  const warnings = routing.warn.map((at) => `${provider.label}: this folder's settings set ${at}; requests go through it.`);
  if (ownDir) {
    // Your setup from ~/.claude. Live: settings, MCP servers and plugins are
    // read now and passed in memory, and the copied folders are brought up to
    // date. Manual: what the last recorded sync wrote.
    const options = setupSync.optionsOf(provider);
    const where = { defaultDir: DEFAULT_CONFIG_DIR, home: HOME };
    if (options.mode === 'auto' && sync) {
      const result = setupSync.syncSetup(configDir, options.parts, { ...where, mode: 'auto' });
      for (const text of result.warnings) if (once(provider.id, text)) warnings.push(`${provider.label}: ${text}`);
      const last = Math.max(options.lastSyncedAt || 0, lastRecorded.get(provider.id) || 0);
      if (result.ok && result.at - last >= RECORD_EVERY_MS) recordSynced(provider.id, result.at);
    }
    const loaded = setupSync.loadSetup(configDir, options, where);
    ({ settings, mcpServers, plugins } = loaded);
    for (const text of loaded.warnings) if (once(provider.id, text)) warnings.push(`${provider.label}: ${text}`);
    if (sync) {
      const notice = missingNotice(provider, configDir, loaded, options.mode);
      if (notice) warnings.push(notice);
    }
  }
  return { profile, env, extraArgs: {}, settings, mcpServers, plugins, warnings };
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
    writeProviders(readProviders().map((p) => (p.id === provider.id ? { ...p, setupNotice: key } : p)));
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
 * The model name to send for a tier ('opus' | 'sonnet' | 'haiku') on a
 * provider. Gateways and clouds name models their own way (a prefix, a
 * version suffix), so a tier maps to the provider's own name when one is set,
 * else to its default model, else stays the alias the CLI understands.
 */
function modelFor(id, tier) {
  const f = getProvider(id)?.fields || {};
  return f[`${tier}Model`] || f.model || tier;
}

/** Which providers can run right now, for the picker. No secrets in the result. */
function profileHealth() {
  return listProfiles().map((p) => {
    try {
      resolveProfile(p.id, { check: true });
      return { ...p, ok: true };
    } catch (err) {
      return { ...p, ok: false, reason: err.message, remedy: err.remedy };
    }
  });
}

/* -------------------------------- editing -------------------------------- */

const slug = (text) =>
  String(text || 'provider')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'provider';

/** What the setup screen may show: everything except secrets. */
function describeProviders() {
  return readProviders().map((p) => ({
    id: p.id,
    label: p.label,
    type: p.type,
    configDir: configDirOf(p),
    fields: { ...(p.fields || {}) },
    sync: setupSync.optionsOf(p),
    keychainItem: p.keychainItem || '',
    hasStoredSecret: Boolean(p.secret),
  }));
}

/**
 * Create or update a provider from the setup screen. `secret`, when given, is
 * encrypted and stored; an empty string clears the stored one.
 */
function saveProvider(input) {
  if (!TYPES[input.type]) throw new ProfileError(`Unknown provider type "${input.type}".`);
  const label = String(input.label || '').trim();
  if (!label) throw new ProfileError('Give the provider a name.');
  const list = readProviders().map((p) => ({ ...p }));
  let existing = list.find((p) => p.id === input.id);
  if (!existing) {
    let id = input.id ? slug(input.id) : slug(label);
    while (list.some((p) => p.id === id)) id = `${id}-2`;
    existing = { id };
    list.push(existing);
  }
  existing.label = label;
  existing.type = input.type;
  const dir = input.configDir ? path.resolve(String(input.configDir).replace(/^~(?=$|[\\/])/, HOME)) : DEFAULT_CONFIG_DIR;
  // Saved as ~/.claude when it is that folder by another name, so plain comparisons elsewhere hold.
  existing.configDir = isDefaultDir(dir) ? DEFAULT_CONFIG_DIR : dir;
  // A save that says nothing about syncing keeps the choices it had.
  existing.sync = input.sync ? setupSync.cleanOptions(input.sync, setupSync.optionsOf(existing)) : setupSync.optionsOf(existing);
  delete existing.shareConnectors;
  existing.keychainItem = String(input.keychainItem || '').trim();
  const fields = {};
  for (const [key, value] of Object.entries(input.fields || {})) {
    if (typeof value === 'boolean') fields[key] = value;
    else if (typeof value === 'string' && value.trim()) fields[key] = value.trim();
  }
  existing.fields = fields;
  if (typeof input.secret === 'string') {
    if (input.secret) existing.secret = encryptSecret(input.secret);
    else delete existing.secret;
  }
  writeProviders(list);
  return existing.id;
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
const syncableProviders = () => listProfiles().filter((p) => !isDefaultDir(p.configDir));

function deleteProvider(id) {
  const list = readProviders().filter((p) => p.id !== id);
  if (!list.length) throw new ProfileError('Keep at least one provider.');
  writeProviders(list);
}

/** Other Claude config folders in your home that hold chat history. */
function discoverConfigDirs() {
  const known = new Set(readProviders().map((p) => pathKey(configDirOf(p))));
  let names = [];
  try {
    names = fs.readdirSync(HOME).filter((n) => /^\.claude[-_.]/.test(n));
  } catch {
    return [];
  }
  return names
    .map((n) => path.join(HOME, n))
    .filter((dir) => !known.has(pathKey(dir)) && fs.existsSync(path.join(dir, 'projects')));
}

/**
 * Suggested fields from a KEY=VALUE env file (an existing shell setup), by
 * suffix, so any vendor's variable names map: *_BASE_URL, *_MODEL,
 * *_OPUS_MODEL, *_SONNET_MODEL, *_HAIKU_MODEL, *_REGION, *_PROJECT_ID.
 * Values that look like secrets are never returned.
 */
function parseEnvFile(text) {
  const vars = {};
  for (const line of String(text).split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim().replace(/\s+#.*$/, '');
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    vars[m[1]] = value;
  }
  const fields = {};
  const pick = (re, field) => {
    const key = Object.keys(vars).find((k) => re.test(k) && vars[k]);
    if (key) fields[field] = vars[key];
  };
  pick(/_OPUS_MODEL$/, 'opusModel');
  pick(/_SONNET_MODEL$/, 'sonnetModel');
  pick(/_HAIKU_MODEL$/, 'haikuModel');
  pick(/^(?!.*_(OPUS|SONNET|HAIKU)_MODEL$).*_MODEL$/, 'model');
  pick(/_BASE_URL$/, 'baseUrl');
  pick(/_REGION$/, 'region');
  pick(/_PROJECT_ID$/, 'projectId');
  const keychain = Object.keys(vars).find((k) => /KEYCHAIN|SERVICE/i.test(k) && vars[k]);
  return { fields, keychainItem: keychain ? vars[keychain] : '' };
}

module.exports = {
  ProfileError,
  DEFAULT_CONFIG_DIR,
  TYPES,
  listProfiles,
  profileHealth,
  resolveProfile,
  configDirOf,
  configDirFor,
  isDefaultDir,
  getProvider,
  uniqueByConfigDir,
  modelFor,
  describeProviders,
  saveProvider,
  deleteProvider,
  syncProvider,
  syncableProviders,
  discoverConfigDirs,
  parseEnvFile,
};
