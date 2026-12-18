'use strict';
/**
 * Keeps a chat's requests going where its provider says, and nowhere else.
 *
 * Two things can quietly send a provider's requests, and with them its login
 * or key, to another endpoint or account: variables inherited from the shell
 * that launched the app, and settings files the CLI reads at start (the
 * provider's own settings.json, and the .claude/settings.json and
 * settings.local.json that come with any repo you open). The first are
 * stripped from every chat's environment before the provider sets its own;
 * the second refuse the chat. Both lists live here, side by side, so the
 * difference between them stays visible.
 */

const path = require('node:path');
const { readJson } = require('./json-file');
const { pathKey } = require('./platform');

/**
 * env variables that pick the backend, the endpoint, the credentials or the
 * config folder: the provider's own business. Stripped from every chat's
 * environment, and never carried over from ~/.claude's settings. Matched
 * without case: Windows reads env names that way.
 */
const ROUTING_ENV =
  /^(ANTHROPIC_\w*|CLAUDE_CODE_USE_\w+|CLAUDE_CODE_SKIP_\w+_AUTH|CLAUDE_CODE_OAUTH_\w+|AWS_BEARER_TOKEN_BEDROCK|VERTEX_REGION_\w+|CLOUD_ML_REGION|CLAUDE_CONFIG_DIR)$/i;

/** Variables the app sets itself, also stripped from the inherited env. */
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

/**
 * `source` with every routing variable removed, but those the provider type
 * keeps, so one provider's settings in the shell cannot redirect another's
 * requests or put it on another login.
 */
function strippedEnv(source, type) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const routes = ROUTING_ENV.test(key) || APP_SET.has(key.toUpperCase());
    if (!routes || INHERITS[type]?.test(key)) env[key] = value;
  }
  return env;
}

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

/** The settings files the CLI loads for a chat: the provider's own, then the working folder's. */
function settingsFiles(configDir, cwd) {
  const files = [{ file: path.join(configDir, 'settings.json'), own: true }];
  if (cwd) for (const name of ['settings.json', 'settings.local.json']) files.push({ file: path.join(cwd, '.claude', name), own: false });
  // One file twice (a chat in your home folder, on ~/.claude): checked once, as your own.
  const seen = new Set();
  return files.filter(({ file }) => {
    const key = pathKey(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Settings that would send this provider's requests, and with them its login
 * or key, somewhere other than where the provider says. Read from the
 * provider's settings.json and, given a working folder, from that folder's
 * .claude/settings.json and settings.local.json. A repo may not reroute any
 * provider; your own settings.json may not reroute one that sends a secret.
 * A value the provider sets itself (in `env`) is no reroute.
 * @returns {{ refuse: string[], warn: string[] }} one "NAME in FILE" per finding
 */
function routingIn(type, configDir, env, cwd) {
  const refuse = [];
  const warn = [];
  for (const { file, own } of settingsFiles(configDir, cwd)) {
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

module.exports = { ROUTING_ENV, strippedEnv, routingIn };
