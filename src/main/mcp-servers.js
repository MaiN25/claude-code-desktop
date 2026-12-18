'use strict';
/**
 * MCP servers: list them, check their health, add and remove them.
 *
 * Reading: the list comes from the same files Claude Code reads
 * (`.claude.json` and the folder's `.mcp.json`), read only, so the scope of
 * each server is known without starting any of them; `checkServers` runs
 * `claude mcp list` for a health check when asked. Changes run `claude mcp
 * add-json|remove` (see config-cli.js).
 *
 * Secrets: env and header values go to the binary on stdin, never into argv,
 * and never back to the renderer: servers are described by their env and
 * header keys only, and URLs without their query string.
 */

const path = require('node:path');
const { readJson } = require('./json-file');
const { samePath } = require('./platform');
const {
  must, failureText, folderOf, bareUrl, checkScope, checkUrl, ConfigError, bad, CONTROL, HOME, TIMEOUTS,
} = require('./config-cli');
const { DEFAULT_CONFIG_DIR } = require('./profiles-store');

const TRANSPORTS = ['stdio', 'http', 'sse'];

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_KEY = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

const LIMITS = { pairs: 32, value: 4096, command: 1024, args: 64, arg: 4096 };

/* ------------------------------- checking ------------------------------- */

function checkName(name) {
  if (typeof name !== 'string' || !SERVER_NAME.test(name)) {
    bad('A server name uses letters, digits, ".", "_" and "-", starts with a letter or digit, and is at most 64 characters.');
  }
  return name;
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

const isEmpty = (object) => Object.keys(object).length === 0;

function stdioConfigOf({ command, args, env, headers }) {
  if (typeof command !== 'string' || !command.trim() || command.length > LIMITS.command || CONTROL.test(command)) {
    bad('A stdio server needs a command, one line, at most 1024 characters.');
  }
  const list = args ?? [];
  if (!Array.isArray(list) || list.length > LIMITS.args) bad(`Arguments must be a list of at most ${LIMITS.args}.`);
  for (const a of list) {
    if (typeof a !== 'string' || a.length > LIMITS.arg || CONTROL.test(a)) bad('Each argument must be one line of text.');
  }
  if (!isEmpty(checkPairs(headers, HEADER_KEY, 'Headers'))) bad('Headers are for http and sse servers.');
  const config = { type: 'stdio', command: command.trim(), args: [...list] };
  const vars = checkPairs(env, ENV_KEY, 'Environment');
  if (!isEmpty(vars)) config.env = vars;
  return config;
}

function remoteConfigOf(type, { url, env, headers }) {
  if (!isEmpty(checkPairs(env, ENV_KEY, 'Environment'))) bad('Environment variables are for stdio servers.');
  const config = { type, url: checkUrl(url) };
  const hs = checkPairs(headers, HEADER_KEY, 'Headers');
  if (!isEmpty(hs)) config.headers = hs;
  return config;
}

/**
 * The server config to hand `claude mcp add-json`, from the add form.
 * Throws ConfigError with a message for the person on any bad field.
 */
function serverConfigOf(form = {}) {
  const type = form.transport || 'stdio';
  if (!TRANSPORTS.includes(type)) bad(`Transport must be one of ${TRANSPORTS.join(', ')}.`);
  return type === 'stdio' ? stdioConfigOf(form) : remoteConfigOf(type, form);
}

/* -------------------------------- reading -------------------------------- */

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
 * The MCP servers that `mainFile` (`.claude.json`) and the working folder
 * configure, by scope: user, local (its entry for the folder) and project (the
 * folder's `.mcp.json`). Read only.
 */
function readServers(mainFile, cwd) {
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

/* ------------------------------- changing ------------------------------- */

/** Servers by scope, read from the config files. */
const listServers = (target, { cwd } = {}) => readServers(mainFileOf(target.configDir), folderOf(cwd));

/** Health of each server, from `claude mcp list`. */
async function checkServers(call, target, { cwd } = {}) {
  const r = await call(target, ['mcp', 'list'], { cwd, timeout: TIMEOUTS.network });
  if (r.code !== 0) throw new ConfigError(failureText(r, 'Could not check the servers.'));
  return parseMcpList(r.stdout);
}

/**
 * Add a server for good. Without secrets the JSON goes in argv; with env
 * or headers it goes on stdin, so no other process can read it.
 */
async function addServer(call, target, { cwd, name, scope, ...form }) {
  checkName(name);
  const at = checkScope(scope) || 'user';
  const config = serverConfigOf(form);
  const secrets = [...Object.values(config.env || {}), ...Object.values(config.headers || {})];
  const json = JSON.stringify(config);
  const args = ['mcp', 'add-json', '-s', at, name, secrets.length ? '-' : json];
  const r = await call(target, args, { cwd, input: secrets.length ? json : '', timeout: TIMEOUTS.write });
  must(r, `Could not add ${name}.`, secrets.filter((v) => v.length >= 3));
  return { name, scope: at };
}

async function removeServer(call, target, { cwd, name, scope }) {
  checkName(name);
  const args = ['mcp', 'remove', name];
  if (scope) args.push('-s', checkScope(scope));
  must(await call(target, args, { cwd, timeout: TIMEOUTS.write }), `Could not remove ${name}.`);
  return { name };
}

module.exports = { listServers, checkServers, addServer, removeServer, serverConfigOf, checkName, readServers, parseMcpList };
