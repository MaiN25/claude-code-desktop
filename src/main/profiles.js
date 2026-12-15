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
 * stay apart, and can take a copy of your setup from ~/.claude (instructions,
 * skills, plugins, MCP servers, settings): see setup-sync.js.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('./json-file');
const setupSync = require('./setup-sync');
const { dataDir } = require('./platform');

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
 * one provider's settings in the shell cannot redirect another's requests.
 */
const OVERRIDES = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'CLOUD_ML_REGION',
  'CLAUDE_CONFIG_DIR',
  // Cost settings the app sets per chat; a shell value must not override them.
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'MAX_MCP_OUTPUT_TOKENS',
  'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS',
];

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

let cache = null;

function readProviders() {
  if (cache) return cache;
  const list = readJson(PROVIDERS_FILE(), null);
  cache = Array.isArray(list) && list.length ? list : DEFAULTS.map((p) => ({ ...p }));
  return cache;
}

/** Written at mode 600: the file holds encrypted secrets and Keychain item names. */
function writeProviders(list) {
  writeJson(PROVIDERS_FILE(), list, { mode: 0o600, indent: 2 });
  cache = list;
}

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

/** Read a generic password from the login Keychain by its item (service) name. macOS only. */
function keychainItem(service) {
  if (!service || process.platform !== 'darwin') return '';
  try {
    return execFileSync('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/** A provider's secret: stored encrypted, else a named Keychain item. */
function secretOf(provider) {
  return decryptSecret(provider.secret) || keychainItem(provider.keychainItem);
}

/* ------------------------------- sharing ------------------------------- */

/**
 * A subscription login must not be sent to another endpoint. If the config's
 * settings.json routes requests elsewhere, refuse rather than leak it.
 */
function redirectIn(configDir) {
  const env = readJson(path.join(configDir, 'settings.json'), {})?.env || {};
  return env.ANTHROPIC_BASE_URL || (env.ANTHROPIC_AUTH_TOKEN ? 'a token set in settings.json' : '');
}

/* ------------------------------- resolve ------------------------------- */

const configDirOf = (provider) => provider.configDir || DEFAULT_CONFIG_DIR;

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
    const dir = configDirOf(provider);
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
 * `sync: false` builds everything but copies nothing, even for a provider
 * that syncs automatically: for helper runs that load no setup.
 */
function resolveProfile(id, { check = false, sync = true } = {}) {
  const provider = getProvider(id);
  if (!provider) throw new ProfileError(`Unknown provider "${id}".`, { remedy: 'Open Providers… to set it up.' });
  const f = provider.fields || {};
  const configDir = configDirOf(provider);
  const profile = { id: provider.id, label: provider.label, configDir };

  const env = { ...process.env };
  for (const key of OVERRIDES) delete env[key];
  if (configDir !== DEFAULT_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = configDir;

  const need = (value, what) => {
    if (!value) throw new ProfileError(`${provider.label}: ${what} is not set.`, { remedy: 'Open Providers… to finish setting it up.' });
    return value;
  };
  // The health check runs on every providers list: it only asks whether a
  // secret is set, without decrypting it or calling `security` for each one.
  const secret = () => (check ? (provider.secret || provider.keychainItem ? 'set' : '') : secretOf(provider));

  switch (provider.type) {
    case 'claude-ai': {
      const redirect = redirectIn(configDir);
      if (redirect) {
        throw new ProfileError(`${provider.label}: settings.json in ${configDir} sends requests to ${redirect}, which would send your login there.`, {
          remedy: 'Remove the ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN env entries from that settings.json, then try again.',
        });
      }
      break;
    }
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

  if (check) return { profile, env: {}, extraArgs: {}, settings: {}, warnings: [] };

  let extraArgs = {};
  let settings = {};
  const warnings = [];
  if (configDir !== DEFAULT_CONFIG_DIR) {
    // Your setup from ~/.claude: copied again now when the provider syncs
    // automatically, else loaded as it was last synced.
    const { mode, parts, lastSyncedAt } = setupSync.optionsOf(provider);
    if (mode === 'auto' && sync) {
      const result = setupSync.syncSetup(configDir, parts, { defaultDir: DEFAULT_CONFIG_DIR, home: HOME });
      warnings.push(...result.warnings);
      const last = Math.max(lastSyncedAt || 0, lastRecorded.get(provider.id) || 0);
      if (result.ok && result.at - last >= RECORD_EVERY_MS) recordSynced(provider.id, result.at);
    }
    ({ extraArgs, settings } = setupSync.syncedFlags(configDir, parts));
  }
  return { profile, env, extraArgs, settings, warnings };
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
  existing.configDir = input.configDir ? path.resolve(String(input.configDir).replace(/^~(?=$|[\\/])/, HOME)) : DEFAULT_CONFIG_DIR;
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
  const { parts } = setupSync.optionsOf(provider);
  const result = setupSync.syncSetup(configDirOf(provider), parts, { defaultDir: DEFAULT_CONFIG_DIR, home: HOME });
  if (result.ok) recordSynced(id, result.at);
  return { ...result, label: provider.label };
}

/** Providers with a folder of their own: the ones a sync applies to. */
const syncableProviders = () => listProfiles().filter((p) => p.configDir !== DEFAULT_CONFIG_DIR);

function deleteProvider(id) {
  const list = readProviders().filter((p) => p.id !== id);
  if (!list.length) throw new ProfileError('Keep at least one provider.');
  writeProviders(list);
}

/** Other Claude config folders in your home that hold chat history. */
function discoverConfigDirs() {
  const known = new Set(readProviders().map(configDirOf));
  let names = [];
  try {
    names = fs.readdirSync(HOME).filter((n) => /^\.claude[-_.]/.test(n));
  } catch {
    return [];
  }
  return names
    .map((n) => path.join(HOME, n))
    .filter((dir) => !known.has(dir) && fs.existsSync(path.join(dir, 'projects')));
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
