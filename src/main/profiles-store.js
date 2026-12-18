'use strict';
/**
 * The providers you set up, kept in `providers.json` beside the app's prefs,
 * and their secrets.
 *
 * Providers are data, never code. A secret (API key, gateway token) is either
 * stored encrypted with Electron's safeStorage, whose key lives in the macOS
 * Keychain (DPAPI on Windows), or on macOS read at start time from a Keychain
 * item you name. Only the main process decrypts one: what the setup screen
 * gets (`describeProviders`) says whether a secret is stored, never what it is.
 *
 * Kept apart from profiles.js, which turns a provider into a chat's
 * environment, so every read and write of the file and every secret sits in
 * one place.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cachedJson } = require('./json-file');
const setupSync = require('./setup-sync');
const { dataDir, pathKey, samePath, keychainPassword } = require('./platform');

const HOME = os.homedir();
const DEFAULT_CONFIG_DIR = path.join(HOME, '.claude');

/**
 * The kinds of provider:
 *  - claude-ai  the Claude subscription login held by the CLI in its config folder
 *  - api-key    an Anthropic API key
 *  - bedrock    Amazon Bedrock, through an AWS profile or the default chain
 *  - vertex     Google Vertex AI, through gcloud application credentials
 *  - gateway    any Anthropic-compatible endpoint: a base URL, a bearer token,
 *               model names and optional extra headers
 */
const TYPES = {
  'claude-ai': { label: 'Claude subscription', secret: false },
  'api-key': { label: 'Anthropic API key', secret: true },
  bedrock: { label: 'Amazon Bedrock', secret: false },
  vertex: { label: 'Google Vertex AI', secret: false },
  gateway: { label: 'Custom gateway', secret: true },
};

class ProfileError extends Error {
  constructor(message, { remedy } = {}) {
    super(message);
    this.name = 'ProfileError';
    this.remedy = remedy;
  }
}

/* ------------------------------- storage ------------------------------- */

/** Written at mode 600: the file holds encrypted secrets and Keychain item names. */
const providersFile = cachedJson(
  () => path.join(dataDir(), 'providers.json'),
  () => [{ id: 'ai', label: 'claude.ai', type: 'claude-ai', configDir: DEFAULT_CONFIG_DIR, fields: {} }],
  { valid: (list) => Array.isArray(list) && list.length > 0, mode: 0o600, indent: 2 },
);

/** Replace one provider's stored entry with `change(entry)`. Throws when the file cannot be written. */
function updateProvider(id, change) {
  providersFile.set(providersFile.get().map((p) => (p.id === id ? change(p) : p)));
}

/* ------------------------------- secrets ------------------------------- */

/** Electron's safeStorage, or null outside Electron (tests, where `electron` is the binary's path). */
function safeStorage() {
  try {
    const electron = require('electron');
    return typeof electron === 'object' ? electron.safeStorage : null;
  } catch {
    return null;
  }
}

function encryptSecret(text) {
  const safe = safeStorage();
  if (!safe?.isEncryptionAvailable()) throw new ProfileError('Secure storage is not available on this computer.');
  return safe.encryptString(text).toString('base64');
}

function decryptSecret(blob) {
  const safe = safeStorage();
  if (!blob || !safe?.isEncryptionAvailable()) return '';
  try {
    return safe.decryptString(Buffer.from(blob, 'base64'));
  } catch {
    return '';
  }
}

/** A provider's secret: stored encrypted, else a named Keychain item. For the main process only. */
function secretOf(provider) {
  return decryptSecret(provider.secret) || keychainPassword(provider.keychainItem);
}

/* ------------------------------- reading ------------------------------- */

const configDirOf = (provider) => provider.configDir || DEFAULT_CONFIG_DIR;

/** Whether a folder is ~/.claude, by any name for it (a link, `~/.Claude` on macOS). */
const isDefaultDir = (dir) => samePath(dir, DEFAULT_CONFIG_DIR);

function listProfiles() {
  return providersFile.get().map((p) => ({ id: p.id, label: p.label, type: p.type, configDir: configDirOf(p) }));
}

function getProvider(id) {
  return providersFile.get().find((p) => p.id === id) || null;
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

/* -------------------------------- editing -------------------------------- */

const slug = (text) =>
  String(text || 'provider')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'provider';

/** What the setup screen may show: everything except secrets. */
function describeProviders() {
  return providersFile.get().map((p) => ({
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
 * @returns {string} the provider's id
 */
function saveProvider(input) {
  if (!TYPES[input.type]) throw new ProfileError(`Unknown provider type "${input.type}".`);
  const label = String(input.label || '').trim();
  if (!label) throw new ProfileError('Give the provider a name.');
  const list = providersFile.get().map((p) => ({ ...p }));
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
  existing.sync = input.sync ? setupSync.cleanOptions(input.sync, setupSync.optionsOf(existing).lastSyncedAt) : setupSync.optionsOf(existing);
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
  providersFile.set(list);
  return existing.id;
}

function deleteProvider(id) {
  const list = providersFile.get().filter((p) => p.id !== id);
  if (!list.length) throw new ProfileError('Keep at least one provider.');
  providersFile.set(list);
}

/** Other Claude config folders in your home that hold chat history. */
function discoverConfigDirs() {
  const known = new Set(providersFile.get().map((p) => pathKey(configDirOf(p))));
  let names;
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
  HOME,
  TYPES,
  updateProvider,
  secretOf,
  configDirOf,
  isDefaultDir,
  listProfiles,
  getProvider,
  configDirFor,
  uniqueByConfigDir,
  describeProviders,
  saveProvider,
  deleteProvider,
  discoverConfigDirs,
  parseEnvFile,
};
