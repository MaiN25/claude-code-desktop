'use strict';
/**
 * Adding and removing MCP servers, and installing, enabling and disabling
 * plugins, through Claude Code's own subcommands.
 *
 * The app never edits Claude Code's config files itself: every change runs
 * the bundled binary (`claude mcp add-json|remove`, `claude plugin
 * install|uninstall|enable|disable`, `claude plugin marketplace add|remove`)
 * with the chosen provider's environment, so CLAUDE_CONFIG_DIR picks its
 * folder. Each run is execFile with an argument array: no shell, a timeout,
 * and names checked against strict patterns first, so nothing typed can
 * become an option or a command.
 *
 * Reading: the server list comes from the same files Claude Code reads
 * (`.claude.json` and the folder's `.mcp.json`), read only, so the scope of
 * each server is known without starting any of them; `checkServers` runs
 * `claude mcp list` for a health check when asked. Plugins and marketplaces
 * come from `claude plugin list --json` and `claude plugin marketplace list
 * --json`.
 *
 * Secrets: env and header values a person types go straight to the binary on
 * stdin, never into argv (where `ps` shows them), never into a log, and never
 * back to the renderer: servers are described by their env and header keys
 * only, and URLs without their query string.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson } = require('./json-file');
const { samePath } = require('./platform');
const setupSync = require('./setup-sync');

const HOME = os.homedir();
const DEFAULT_CONFIG_DIR = path.join(HOME, '.claude');

/** The target that means ~/.claude itself, whatever providers exist. */
const DEFAULT_TARGET = '~';

const SCOPES = ['user', 'local', 'project'];
const TRANSPORTS = ['stdio', 'http', 'sse'];

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(@[A-Za-z0-9][A-Za-z0-9_.-]{0,99})?$/;
const MARKETPLACE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_KEY = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const LIMITS = { pairs: 32, value: 4096, command: 1024, args: 64, arg: 4096, url: 2048 };

const TIMEOUTS = { read: 30_000, write: 60_000, network: 180_000 };

class ConfigError extends Error {}

const bad = (message) => {
  throw new ConfigError(message);
};

/* ------------------------------- checking ------------------------------- */

function checkName(name) {
  if (typeof name !== 'string' || !SERVER_NAME.test(name)) {
    bad('A server name uses letters, digits, ".", "_" and "-", starts with a letter or digit, and is at most 64 characters.');
  }
  return name;
}

function checkScope(scope, fallback = 'user') {
  if (scope === undefined || scope === null || scope === '') return fallback;
  if (!SCOPES.includes(scope)) bad(`Scope must be one of ${SCOPES.join(', ')}.`);
  return scope;
}

function checkPluginId(id) {
  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) bad('A plugin id looks like name or name@marketplace.');
  return id;
}

/** An http(s) URL, or a ConfigError. */
function checkUrl(url, what = 'The URL') {
  if (typeof url !== 'string' || !url || url.length > LIMITS.url || CONTROL.test(url)) bad(`${what} is missing or too long.`);
  let u;
  try {
    u = new URL(url);
  } catch {
    bad(`${what} is not a valid URL.`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') bad(`${what} must start with https:// or http://.`);
  return u.href;
}

/**
 * Key/value pairs from the form, checked: at most 32, keys by `keyPattern`,
 * values plain text up to 4096 characters. Accepts an object or
 * `[{ key, value }]`.
 */
function checkPairs(input, keyPattern, what) {
  if (input === undefined || input === null) return {};
  const list = Array.isArray(input)
    ? input
    : typeof input === 'object'
      ? Object.entries(input).map(([key, value]) => ({ key, value }))
      : bad(`${what} must be a list of names and values.`);
  const out = {};
  for (const item of list) {
    const key = typeof item?.key === 'string' ? item.key.trim() : '';
    const value = item?.value;
    if (!key && (value === undefined || value === '')) continue;
    if (!keyPattern.test(key)) bad(`${what}: "${key.slice(0, 40)}" is not a valid name.`);
    if (typeof value !== 'string' || value.length > LIMITS.value || CONTROL.test(value)) {
      bad(`${what}: the value of ${key} must be one line of text, at most ${LIMITS.value} characters.`);
    }
    out[key] = value;
  }
  if (Object.keys(out).length > LIMITS.pairs) bad(`${what}: at most ${LIMITS.pairs} entries.`);
  return out;
}

/**
 * The server config to hand `claude mcp add-json`, from the add form.
 * Throws ConfigError with a message for the person on any bad field.
 */
function serverConfigOf({ transport, command, args, url, env, headers } = {}) {
  const type = transport || 'stdio';
  if (!TRANSPORTS.includes(type)) bad(`Transport must be one of ${TRANSPORTS.join(', ')}.`);
  if (type === 'stdio') {
    if (typeof command !== 'string' || !command.trim() || command.length > LIMITS.command || CONTROL.test(command)) {
      bad('A stdio server needs a command, one line, at most 1024 characters.');
    }
    const list = args === undefined || args === null ? [] : args;
    if (!Array.isArray(list) || list.length > LIMITS.args) bad(`Arguments must be a list of at most ${LIMITS.args}.`);
    for (const a of list) {
      if (typeof a !== 'string' || a.length > LIMITS.arg || CONTROL.test(a)) bad('Each argument must be one line of text.');
    }
    if (headers && Object.keys(checkPairs(headers, HEADER_KEY, 'Headers')).length) bad('Headers are for http and sse servers.');
    const config = { type: 'stdio', command: command.trim(), args: [...list] };
    const vars = checkPairs(env, ENV_KEY, 'Environment');
    if (Object.keys(vars).length) config.env = vars;
    return config;
  }
  if (env && Object.keys(checkPairs(env, ENV_KEY, 'Environment')).length) bad('Environment variables are for stdio servers.');
  const config = { type, url: checkUrl(url) };
  const hs = checkPairs(headers, HEADER_KEY, 'Headers');
  if (Object.keys(hs).length) config.headers = hs;
  return config;
}

/** Whether a config carries anything that must not be put in argv. */
const hasSecrets = (config) => Boolean(Object.keys(config.env || {}).length || Object.keys(config.headers || {}).length);

/** Every secret value of a config, to scrub from what the CLI prints. */
const secretsOf = (config) => [...Object.values(config.env || {}), ...Object.values(config.headers || {})].filter((v) => v.length >= 3);

function scrub(text, secrets) {
  let out = String(text || '');
  for (const s of secrets) out = out.split(s).join('•••');
  return out;
}

/** A marketplace source: owner/repo, an https or git URL, or an absolute local folder. */
function checkMarketplaceSource(source) {
  if (typeof source !== 'string') bad('Enter a marketplace: owner/repo, a URL or a folder.');
  const s = source.trim();
  if (!s || s.length > LIMITS.url || CONTROL.test(s) || s.startsWith('-')) bad('Enter a marketplace: owner/repo, a URL or a folder.');
  if (GITHUB_REPO.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return checkUrl(s, 'The marketplace URL');
  if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9_.\/-]+$/.test(s)) return s;
  if (path.isAbsolute(s)) {
    if (!fs.existsSync(s)) bad('That marketplace folder does not exist.');
    return s;
  }
  bad('A marketplace is owner/repo, an https:// or git@ URL, or an absolute folder path.');
}

/** A working folder for local and project scope: an existing absolute directory, else home. */
function folderOf(cwd) {
  if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) return HOME;
  try {
    return fs.statSync(cwd).isDirectory() ? cwd : HOME;
  } catch {
    return HOME;
  }
}

/* -------------------------------- running -------------------------------- */

/**
 * Run the binary once: `{ code, stdout, stderr }`. Never through a shell.
 * `input` goes to stdin; stdin is closed either way, so nothing waits on a
 * prompt.
 */
function runBinary(binary, args, { env, cwd, input = '', timeout = TIMEOUTS.read } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err?.message || String(err) });
      return;
    }
    const out = [];
    const errs = [];
    let size = 0;
    const cap = 16 * 1024 * 1024;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size <= cap) out.push(d);
    });
    child.stderr.on('data', (d) => errs.push(d));
    child.on('error', (err) => errs.push(Buffer.from(err?.message || String(err))));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? -1 : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: timedOut ? 'Claude Code did not answer in time.' : Buffer.concat(errs).toString('utf8'),
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** The last line of output that parses as JSON, or null. */
function lastJson(text) {
  const lines = String(text || '').trim().split('\n').reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) continue;
    try {
      return JSON.parse(t);
    } catch {
      /* not this one */
    }
  }
  try {
    return JSON.parse(String(text || ''));
  } catch {
    return null;
  }
}

/** One readable line from a failed run. */
function failureText(result, fallback) {
  const json = lastJson(result.stdout);
  const text = (json && typeof json.message === 'string' && json.message) || result.stderr || result.stdout || fallback;
  return String(text).replace(/^\s*✘\s*/, '').trim().split('\n').slice(0, 3).join(' ').slice(0, 400) || fallback;
}

const IN_SESSION = /inside a Claude Code session/i;

/* -------------------------------- reading -------------------------------- */

/** A URL without credentials, query or fragment: what may be shown. */
function bareUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '';
  }
}

/** What the renderer may see of one server config: no env or header values, no args. */
function describeServer(name, config, scope) {
  const c = config && typeof config === 'object' ? config : {};
  const type = c.type || (c.command ? 'stdio' : c.url ? 'http' : 'unknown');
  return {
    name,
    scope,
    type,
    address: c.url ? bareUrl(c.url) : c.command ? path.basename(String(c.command)) : '',
    argCount: Array.isArray(c.args) ? c.args.length : 0,
    envKeys: c.env && typeof c.env === 'object' ? Object.keys(c.env).slice(0, LIMITS.pairs) : [],
    headerKeys: c.headers && typeof c.headers === 'object' ? Object.keys(c.headers).slice(0, LIMITS.pairs) : [],
  };
}

/** Where Claude Code keeps `.claude.json` for a config folder. */
const mainFileOf = (configDir) =>
  samePath(configDir, DEFAULT_CONFIG_DIR) ? path.join(HOME, '.claude.json') : path.join(configDir, '.claude.json');

/**
 * The MCP servers a config folder and working folder configure, by scope:
 * user (`.claude.json`), local (its entry for the folder) and project (the
 * folder's `.mcp.json`). Read only.
 */
function readServers(configDir, cwd, { mainFile = mainFileOf(configDir) } = {}) {
  const main = readJson(mainFile, null) || {};
  const out = [];
  const add = (servers, scope) => {
    if (!servers || typeof servers !== 'object') return;
    for (const [name, config] of Object.entries(servers)) out.push(describeServer(name, config, scope));
  };
  add(main.mcpServers, 'user');
  const projects = main.projects && typeof main.projects === 'object' ? main.projects : {};
  const key = Object.keys(projects).find((p) => samePath(p, cwd));
  if (key) add(projects[key]?.mcpServers, 'local');
  add(readJson(path.join(cwd, '.mcp.json'), null)?.mcpServers, 'project');
  return out;
}

const STATUS_WORDS = [
  [/connected/i, 'connected'],
  [/needs auth|authenticat/i, 'needs-auth'],
  [/pending/i, 'pending'],
  [/not checked|disabled/i, 'not-checked'],
  [/fail/i, 'failed'],
];

/**
 * `claude mcp list` output as `[{ name, status, detail }]`. Each server is one
 * line, `name: target - status`; the target is never kept, and the detail
 * stops before the CLI's explanation (it can quote a server's reply).
 */
function parseMcpList(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const colon = line.indexOf(': ');
    const dash = line.lastIndexOf(' - ');
    if (colon <= 0 || dash <= colon) continue;
    const name = line.slice(0, colon);
    if (/\s/.test(name)) continue;
    const statusText = line.slice(dash + 3).replace(/^[^A-Za-z]+/, '');
    const short = statusText.split(/ — | \(/)[0].trim().slice(0, 80);
    const status = STATUS_WORDS.find(([re]) => re.test(short))?.[1] || 'unknown';
    out.push({ name, status, detail: short });
  }
  return out;
}

/** One installed plugin as the renderer may see it. */
function describePlugin(p) {
  const id = String(p?.id || '');
  return {
    id,
    name: typeof p.displayName === 'string' ? p.displayName.slice(0, 100) : id.split('@')[0],
    version: typeof p.version === 'string' ? p.version.slice(0, 40) : '',
    scope: SCOPES.includes(p.scope) || p.scope === 'managed' ? p.scope : 'user',
    enabled: Boolean(p.enabled),
    builtin: id.endsWith('@builtin'),
    summary: typeof p.summary === 'string' ? p.summary.slice(0, 200) : '',
    projectPath: typeof p.projectPath === 'string' ? p.projectPath : '',
  };
}

function describeMarketplace(m) {
  const where = m.repo || (m.url ? bareUrl(m.url) || '' : '') || m.path || '';
  return { name: String(m?.name || ''), source: String(m?.source || ''), where: String(where).slice(0, 300) };
}

/* ------------------------------- the module ------------------------------- */

/**
 * Bind the commands to a binary and a way to run it (both replaceable in
 * tests).
 */
function create({ binary, run = runBinary } = {}) {
  const exe = () => {
    const b = typeof binary === 'function' ? binary() : binary;
    if (!b) bad('The Claude Code binary bundled with the app was not found.');
    return b;
  };

  /** Run one subcommand for a target `{ env, configDir }` in `cwd`. */
  const call = (target, args, opts = {}) => run(exe(), args, { env: target.env, cwd: folderOf(opts.cwd), input: opts.input, timeout: opts.timeout });

  const must = (result, fallback, secrets = []) => {
    const json = lastJson(result.stdout);
    if (result.code === 0 && (!json || json.outcome === undefined || json.outcome === 'ok')) return json;
    const text = scrub(failureText(result, fallback), secrets);
    const err = new ConfigError(text);
    if (IN_SESSION.test(text)) {
      err.remedy = 'The app was started from inside a Claude Code session. Start it from the Dock or Finder, then try again.';
    }
    throw err;
  };

  return {
    /** Servers by scope, read from the config files. */
    listServers(target, { cwd } = {}) {
      return readServers(target.configDir, folderOf(cwd), target.mainFile ? { mainFile: target.mainFile } : undefined);
    },

    /** Health of each server, from `claude mcp list`. */
    async checkServers(target, { cwd } = {}) {
      const r = await call(target, ['mcp', 'list'], { cwd, timeout: TIMEOUTS.network });
      if (r.code !== 0) throw new ConfigError(failureText(r, 'Could not check the servers.'));
      return parseMcpList(r.stdout);
    },

    /**
     * Add a server for good. Without secrets the JSON goes in argv; with env
     * or headers it goes on stdin, so no other process can read it.
     */
    async addServer(target, { cwd, name, scope, ...form }) {
      checkName(name);
      const at = checkScope(scope, 'user');
      const config = serverConfigOf(form);
      const secret = hasSecrets(config);
      const json = JSON.stringify(config);
      const args = ['mcp', 'add-json', '-s', at, name, secret ? '-' : json];
      const r = await call(target, args, { cwd, input: secret ? json : '', timeout: TIMEOUTS.write });
      must(r, `Could not add ${name}.`, secretsOf(config));
      return { name, scope: at };
    },

    async removeServer(target, { cwd, name, scope }) {
      checkName(name);
      const args = ['mcp', 'remove', name];
      if (scope) args.push('-s', checkScope(scope));
      must(await call(target, args, { cwd, timeout: TIMEOUTS.write }), `Could not remove ${name}.`);
      return { name };
    },

    async listPlugins(target, { cwd } = {}) {
      const [plugins, markets] = await Promise.all([
        call(target, ['plugin', 'list', '--json'], { cwd, timeout: TIMEOUTS.read }),
        call(target, ['plugin', 'marketplace', 'list', '--json'], { cwd, timeout: TIMEOUTS.read }),
      ]);
      const installed = lastJson(plugins.stdout);
      const marketplaces = lastJson(markets.stdout);
      if (plugins.code !== 0 || !Array.isArray(installed)) throw new ConfigError(failureText(plugins, 'Could not list plugins.'));
      return {
        installed: installed.map(describePlugin).filter((p) => PLUGIN_ID.test(p.id)),
        marketplaces: Array.isArray(marketplaces) ? marketplaces.map(describeMarketplace) : [],
      };
    },

    /** Plugins the marketplaces offer, for the install picker. */
    async availablePlugins(target, { cwd } = {}) {
      const r = await call(target, ['plugin', 'list', '--json', '--available'], { cwd, timeout: TIMEOUTS.read });
      const json = lastJson(r.stdout);
      if (r.code !== 0 || !Array.isArray(json?.available)) throw new ConfigError(failureText(r, 'Could not list available plugins.'));
      return json.available
        .filter((p) => typeof p?.pluginId === 'string' && PLUGIN_ID.test(p.pluginId))
        .slice(0, 3000)
        .map((p) => ({
          id: p.pluginId,
          name: String(p.name || '').slice(0, 100),
          description: String(p.description || '').slice(0, 300),
          marketplace: String(p.marketplaceName || '').slice(0, 100),
          version: String(p.version || '').slice(0, 40),
        }));
    },

    /** Install from a marketplace. A plugin that runs a command to install is refused here: that needs a person at a terminal. */
    async installPlugin(target, { cwd, id, scope }) {
      checkPluginId(id);
      const args = ['plugin', 'install', '--json', '-s', checkScope(scope, 'user'), id];
      must(await call(target, args, { cwd, timeout: TIMEOUTS.network }), `Could not install ${id}.`);
      return { id };
    },

    async uninstallPlugin(target, { cwd, id, scope }) {
      checkPluginId(id);
      if (id.endsWith('@builtin')) bad('Built-in plugins can be turned off, not uninstalled.');
      const args = ['plugin', 'uninstall', '--json', '-s', checkScope(scope, 'user'), id];
      must(await call(target, args, { cwd, timeout: TIMEOUTS.write }), `Could not uninstall ${id}.`);
      return { id };
    },

    /** Turn an installed plugin on or off. Only ids `plugin list` reports: the CLI accepts any id. */
    async setPluginEnabled(target, { cwd, id, scope, enabled }) {
      checkPluginId(id);
      const { installed } = await this.listPlugins(target, { cwd });
      if (!installed.some((p) => p.id === id)) bad(`${id} is not installed.`);
      const args = ['plugin', enabled ? 'enable' : 'disable', '--json'];
      if (scope) args.push('-s', checkScope(scope));
      args.push(id);
      must(await call(target, args, { cwd, timeout: TIMEOUTS.write }), `Could not turn ${id} ${enabled ? 'on' : 'off'}.`);
      return { id, enabled: Boolean(enabled) };
    },

    async addMarketplace(target, { cwd, source, scope }) {
      const s = checkMarketplaceSource(source);
      const args = ['plugin', 'marketplace', 'add', '--json', '--scope', checkScope(scope, 'user'), s];
      const json = must(await call(target, args, { cwd, timeout: TIMEOUTS.network }), 'Could not add the marketplace.');
      return { name: typeof json?.marketplace === 'string' ? json.marketplace : '' };
    },

    async removeMarketplace(target, { cwd, name }) {
      if (typeof name !== 'string' || !MARKETPLACE_NAME.test(name)) bad('That is not a marketplace name.');
      must(await call(target, ['plugin', 'marketplace', 'remove', '--json', name], { cwd, timeout: TIMEOUTS.write }), `Could not remove ${name}.`);
      return { name };
    },
  };
}

/* --------------------------- refreshing a chat --------------------------- */

/** Servers this app handed a chat with setMcpServers, per chat: later calls must name them all, or they go. */
const liveServers = new WeakMap();

/**
 * Bring a running chat up to date after a change, through its SDK query:
 * a new server is added with setMcpServers, a removed one switched off (or
 * dropped, if this app added it), plugins reloaded from disk. `plugins` are
 * extra local plugin paths to load (a live-synced provider's). Never throws.
 * @returns {Promise<{ ok: boolean, note?: string }>}
 */
async function refreshChat(conversation, change) {
  const query = conversation?.query;
  if (!query) return { ok: false, note: 'The chat is not attached.' };
  try {
    if (change.kind === 'server-added' && change.config) {
      const map = liveServers.get(conversation) || {};
      map[change.name] = change.config;
      liveServers.set(conversation, map);
      const r = await query.setMcpServers({ ...map });
      const error = r?.errors?.[change.name];
      return error ? { ok: false, note: `${change.name} was added, but did not connect in this chat yet.` } : { ok: true };
    }
    if (change.kind === 'server-removed') {
      const map = liveServers.get(conversation);
      if (map && map[change.name]) {
        delete map[change.name];
        await query.setMcpServers({ ...map });
      } else {
        await query.toggleMcpServer(change.name, false);
      }
      return { ok: true };
    }
    if (change.kind === 'plugins') {
      const add = (change.plugins || []).filter((p) => p && p.type === 'local' && path.isAbsolute(p.path));
      await query.reloadPlugins({ refuseIfBusy: true, ...(add.length ? { addPlugins: add } : {}) });
      return { ok: true };
    }
    return { ok: true };
  } catch (err) {
    if (err?.errorCode === 'reload_plugins_busy') return { ok: false, note: 'The chat is busy: plugins reload in chats started from now on.' };
    return { ok: false, note: `The open chat could not pick up the change: ${String(err?.message || err).slice(0, 200)}` };
  }
}

/**
 * Whether a change to `targetDir` (in `cwd` for local and project scope)
 * reaches a chat: one on that config folder, or one whose provider loads
 * MCP servers or plugins live from ~/.claude when the change was there.
 */
function reaches({ chatDir, chatCwd, live }, { targetDir, cwd, scope, part }) {
  const sameFolder = samePath(chatDir, targetDir) || (live?.[part] && samePath(targetDir, DEFAULT_CONFIG_DIR) && (part !== 'mcp' || scope === 'user'));
  if (!sameFolder) return false;
  if (scope === 'local' || scope === 'project') return samePath(chatCwd, cwd);
  return true;
}

/** What a provider's live sync loads from ~/.claude: `{ mcp, plugins }`. */
function liveParts(provider) {
  const o = setupSync.optionsOf(provider || {});
  return { mcp: o.mode === 'auto' && Boolean(o.parts.mcp), plugins: o.mode === 'auto' && Boolean(o.parts.plugins) };
}

module.exports = {
  create,
  runBinary,
  refreshChat,
  reaches,
  liveParts,
  serverConfigOf,
  checkMarketplaceSource,
  checkPluginId,
  checkName,
  readServers,
  describeServer,
  parseMcpList,
  describePlugin,
  scrub,
  bareUrl,
  ConfigError,
  SCOPES,
  TRANSPORTS,
  DEFAULT_TARGET,
  DEFAULT_CONFIG_DIR,
};
