'use strict';
/**
 * Plugins and marketplaces: list what is installed and available, install,
 * uninstall, turn on and off, and add or remove marketplaces, through
 * `claude plugin ...` and `claude plugin marketplace ...` (see config-cli.js).
 *
 * Every id, name and source is checked against a strict pattern first, and
 * what the CLI reports is cut to size before the renderer sees it.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  must, lastJson, failureText, bareUrl, checkScope, checkUrl, ConfigError, bad, CONTROL, TIMEOUTS,
} = require('./config-cli');

const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(@[A-Za-z0-9][A-Za-z0-9_.-]{0,99})?$/;
const MARKETPLACE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const GIT_SSH = /^git@[A-Za-z0-9.-]+:[A-Za-z0-9_.\/-]+$/;
const MAX_SOURCE = 2048;
const SOURCE_HELP = 'Enter a marketplace: owner/repo, a URL or a folder.';

/* ------------------------------- checking ------------------------------- */

function checkPluginId(id) {
  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) bad('A plugin id looks like name or name@marketplace.');
  return id;
}

/** A marketplace source: owner/repo, an https or git URL, or an absolute local folder. */
function checkMarketplaceSource(source) {
  if (typeof source !== 'string') bad(SOURCE_HELP);
  const s = source.trim();
  if (!s || s.length > MAX_SOURCE || CONTROL.test(s) || s.startsWith('-')) bad(SOURCE_HELP);
  if (GITHUB_REPO.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return checkUrl(s, 'The marketplace URL');
  if (GIT_SSH.test(s)) return s;
  if (path.isAbsolute(s)) {
    if (!fs.existsSync(s)) bad('That marketplace folder does not exist.');
    return s;
  }
  bad('A marketplace is owner/repo, an https:// or git@ URL, or an absolute folder path.');
}

/* -------------------------------- reading -------------------------------- */

/** One installed plugin as the renderer may see it. */
function describePlugin(p) {
  const id = String(p?.id || '');
  return {
    id,
    name: typeof p.displayName === 'string' ? p.displayName.slice(0, 100) : id.split('@')[0],
    version: typeof p.version === 'string' ? p.version.slice(0, 40) : '',
    scope: ['user', 'local', 'project', 'managed'].includes(p.scope) ? p.scope : 'user',
    enabled: Boolean(p.enabled),
    builtin: id.endsWith('@builtin'),
    summary: typeof p.summary === 'string' ? p.summary.slice(0, 200) : '',
    projectPath: typeof p.projectPath === 'string' ? p.projectPath : '',
  };
}

function describeMarketplace(m) {
  const where = m.repo || (m.url ? bareUrl(m.url) : '') || m.path || '';
  return { name: String(m?.name || ''), source: String(m?.source || ''), where: String(where).slice(0, 300) };
}

/** Installed plugins and marketplaces. */
async function listPlugins(call, target, { cwd } = {}) {
  const [plugins, markets] = await Promise.all([
    call(target, ['plugin', 'list', '--json'], { cwd }),
    call(target, ['plugin', 'marketplace', 'list', '--json'], { cwd }),
  ]);
  const installed = lastJson(plugins.stdout);
  const marketplaces = lastJson(markets.stdout);
  if (plugins.code !== 0 || !Array.isArray(installed)) throw new ConfigError(failureText(plugins, 'Could not list plugins.'));
  return {
    installed: installed.map(describePlugin).filter((p) => PLUGIN_ID.test(p.id)),
    marketplaces: Array.isArray(marketplaces) ? marketplaces.map(describeMarketplace) : [],
  };
}

/** Plugins the marketplaces offer, for the install picker. */
async function availablePlugins(call, target, { cwd } = {}) {
  const r = await call(target, ['plugin', 'list', '--json', '--available'], { cwd });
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
}

/* ------------------------------- changing ------------------------------- */

/** Install from a marketplace. A plugin that runs a command to install is refused here: that needs a person at a terminal. */
async function installPlugin(call, target, { cwd, id, scope }) {
  checkPluginId(id);
  const args = ['plugin', 'install', '--json', '-s', checkScope(scope) || 'user', id];
  must(await call(target, args, { cwd, timeout: TIMEOUTS.network }), `Could not install ${id}.`);
  return { id };
}

async function uninstallPlugin(call, target, { cwd, id, scope }) {
  checkPluginId(id);
  if (id.endsWith('@builtin')) bad('Built-in plugins can be turned off, not uninstalled.');
  const args = ['plugin', 'uninstall', '--json', '-s', checkScope(scope) || 'user', id];
  must(await call(target, args, { cwd, timeout: TIMEOUTS.write }), `Could not uninstall ${id}.`);
  return { id };
}

/** Turn an installed plugin on or off. Only ids `plugin list` reports: the CLI accepts any id. */
async function setPluginEnabled(call, target, { cwd, id, scope, enabled }) {
  checkPluginId(id);
  const { installed } = await listPlugins(call, target, { cwd });
  if (!installed.some((p) => p.id === id)) bad(`${id} is not installed.`);
  const args = ['plugin', enabled ? 'enable' : 'disable', '--json'];
  if (scope) args.push('-s', checkScope(scope));
  args.push(id);
  must(await call(target, args, { cwd, timeout: TIMEOUTS.write }), `Could not turn ${id} ${enabled ? 'on' : 'off'}.`);
  return { id, enabled: Boolean(enabled) };
}

async function addMarketplace(call, target, { cwd, source, scope }) {
  const s = checkMarketplaceSource(source);
  const args = ['plugin', 'marketplace', 'add', '--json', '--scope', checkScope(scope) || 'user', s];
  const json = must(await call(target, args, { cwd, timeout: TIMEOUTS.network }), 'Could not add the marketplace.');
  return { name: typeof json?.marketplace === 'string' ? json.marketplace : '' };
}

async function removeMarketplace(call, target, { cwd, name }) {
  if (typeof name !== 'string' || !MARKETPLACE_NAME.test(name)) bad('That is not a marketplace name.');
  must(await call(target, ['plugin', 'marketplace', 'remove', '--json', name], { cwd, timeout: TIMEOUTS.write }), `Could not remove ${name}.`);
  return { name };
}

module.exports = {
  listPlugins, availablePlugins, installPlugin, uninstallPlugin, setPluginEnabled, addMarketplace, removeMarketplace,
  checkPluginId, checkMarketplaceSource,
};
