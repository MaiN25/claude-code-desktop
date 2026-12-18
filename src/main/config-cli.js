'use strict';
/**
 * Running Claude Code's own subcommands safely, for the MCP server and plugin
 * managers (mcp-servers.js, plugins.js).
 *
 * The app never edits Claude Code's config files itself: every change runs
 * the bundled binary with the chosen provider's environment, so
 * CLAUDE_CONFIG_DIR picks its folder. Each run is spawn with an argument
 * array: no shell, a timeout, and names checked against strict patterns
 * first, so nothing typed can become an option or a command.
 *
 * Secrets: env and header values a person types go straight to the binary on
 * stdin, never into argv (where `ps` shows them), never into a log: `must`
 * scrubs them from any error text before it reaches the renderer.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const DEFAULT_CONFIG_DIR = path.join(HOME, '.claude');

const SCOPES = ['user', 'local', 'project'];
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_URL = 2048;
const TIMEOUTS = { read: 30_000, write: 60_000, network: 180_000 };

const IN_SESSION = /inside a Claude Code session/i;

/** A message for the person; `remedy` says what to do about it. */
class ConfigError extends Error {}

const bad = (message) => {
  throw new ConfigError(message);
};

/* ------------------------------- checking ------------------------------- */

/** The scope, '' when none was given, or a ConfigError. */
function checkScope(scope) {
  if (scope === undefined || scope === null || scope === '') return '';
  if (!SCOPES.includes(scope)) bad(`Scope must be one of ${SCOPES.join(', ')}.`);
  return scope;
}

/** A URL without credentials, query or fragment: what may be shown. */
function bareUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '';
  }
}

/** An http(s) URL, or a ConfigError. */
function checkUrl(url, what = 'The URL') {
  if (typeof url !== 'string' || !url || url.length > MAX_URL || CONTROL.test(url)) bad(`${what} is missing or too long.`);
  let u;
  try {
    u = new URL(url);
  } catch {
    bad(`${what} is not a valid URL.`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') bad(`${what} must start with https:// or http://.`);
  return u.href;
}

/** A working folder for local and project scope: an existing absolute directory, else home. */
function folderOf(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return HOME;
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

/**
 * A function that runs one subcommand for a target `{ env, configDir }`:
 * `call(target, args, { cwd, input, timeout })`. `binary()` finds the bundled
 * binary; `run` is replaceable in tests.
 */
function caller({ binary, run = runBinary }) {
  return (target, args, { cwd, input, timeout } = {}) => {
    const exe = binary();
    if (!exe) bad('The Claude Code binary bundled with the app was not found.');
    return run(exe, args, { env: target.env, cwd: folderOf(cwd), input, timeout });
  };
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

function scrub(text, secrets) {
  let out = String(text || '');
  for (const s of secrets) out = out.split(s).join('•••');
  return out;
}

/**
 * The parsed JSON of a run that worked (null when it printed none), or a
 * ConfigError with one readable line, without any of `secrets`.
 */
function must(result, fallback, secrets = []) {
  const json = lastJson(result.stdout);
  if (result.code === 0 && (!json || json.outcome === undefined || json.outcome === 'ok')) return json;
  const text = scrub(failureText(result, fallback), secrets);
  const err = new ConfigError(text);
  if (IN_SESSION.test(text)) {
    err.remedy = 'The app was started from inside a Claude Code session. Start it from the Dock or Finder, then try again.';
  }
  throw err;
}

module.exports = {
  caller,
  must,
  lastJson,
  failureText,
  folderOf,
  bareUrl,
  checkScope,
  checkUrl,
  ConfigError,
  bad,
  CONTROL,
  HOME,
  DEFAULT_CONFIG_DIR,
  TIMEOUTS,
};
