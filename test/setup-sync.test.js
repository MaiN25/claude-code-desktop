'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sync = require('../src/main/setup-sync');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A fake home with a default ~/.claude holding one of everything. */
function fakeHome() {
  const home = tmp('ccd-sync-home-');
  const def = path.join(home, '.claude');
  fs.mkdirSync(path.join(def, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(path.join(def, 'skills', 'review', 'SKILL.md'), 'review skill');
  fs.mkdirSync(path.join(def, 'skills', '.trash'), { recursive: true });
  fs.writeFileSync(path.join(def, 'CLAUDE.md'), 'my rules');
  const pluginDir = path.join(def, 'plugins', 'cache', 'mkt', 'a', '1.0.0');
  const offDir = path.join(def, 'plugins', 'cache', 'mkt', 'b', '1.0.0');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(offDir, { recursive: true });
  fs.writeFileSync(
    path.join(def, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'a@mkt': [{ scope: 'user', installPath: pluginDir }],
        'b@mkt': [{ scope: 'user', installPath: offDir }],
        'p@mkt': [{ scope: 'project', projectPath: '/x', installPath: pluginDir }],
      },
    }),
  );
  fs.writeFileSync(
    path.join(def, 'settings.json'),
    JSON.stringify({
      model: 'opus',
      enabledPlugins: { 'a@mkt': true, 'b@mkt': false, 'p@mkt': true },
      extraKnownMarketplaces: { mkt: {} },
      pluginConfigs: { 'a@mkt': { k: 1 } },
      permissions: { allow: ['Bash(ls)'] },
      env: { ENABLE_TOOL_SEARCH: '1', ANTHROPIC_BASE_URL: 'https://elsewhere', AWS_PROFILE: 'x' },
    }),
  );
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { jira: { command: 'jira' } }, oauthAccount: { email: 'x' } }));
  return { home, def, pluginDir };
}

const all = Object.fromEntries(sync.PARTS.map((p) => [p.id, true]));
const manualSync = (dir, parts, where) => sync.syncSetup(dir, parts, { ...where, mode: 'manual' });

test('manual: copies every chosen part, and a chat loads what that sync wrote', () => {
  const { home, def, pluginDir } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const result = manualSync(dir, all, { defaultDir: def, home });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'my rules');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'review', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'skills', '.trash')), 'hidden entries stay behind');
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')), 'plugin lists are never copied');

  const loaded = sync.loadSetup(dir, { mode: 'manual', parts: all, lastSyncedAt: result.at }, { defaultDir: def, home });
  assert.deepEqual(loaded.mcpServers, { jira: { command: 'jira' } }, 'only servers, never the account');
  assert.deepEqual(loaded.plugins, [{ type: 'local', path: pluginDir }], 'enabled user-scope plugins, by path');
  assert.deepEqual(loaded.settings.pluginConfigs, { 'a@mkt': { k: 1 } });
  assert.ok(!('enabledPlugins' in loaded.settings) && !('extraKnownMarketplaces' in loaded.settings));
  assert.deepEqual(loaded.settings.permissions, { allow: ['Bash(ls)'] });
  assert.deepEqual(loaded.settings.env, { ENABLE_TOOL_SEARCH: '1' }, 'routing and cloud env is never carried');
  assert.ok(!('model' in loaded.settings));
});

test('manual: nothing loads before a recorded sync, and stale snapshots are ignored', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'shared-mcp.json'), JSON.stringify({ mcpServers: { old: { command: 'old' } } }));
  fs.writeFileSync(path.join(dir, 'shared-settings.json'), JSON.stringify({ permissions: { allow: ['Bash(rm)'] } }));
  const where = { defaultDir: def, home };
  const never = sync.loadSetup(dir, { mode: 'manual', parts: all, lastSyncedAt: null }, where);
  assert.deepEqual(never, { settings: {}, mcpServers: {}, plugins: [], warnings: [] });

  const old = Date.now() - 60_000;
  fs.utimesSync(path.join(dir, 'shared-mcp.json'), old / 1000, old / 1000);
  const after = sync.loadSetup(dir, { mode: 'manual', parts: all, lastSyncedAt: Date.now() }, where);
  assert.deepEqual(after.mcpServers, {}, 'a file older than the last sync is not that sync\'s');

  // A sync with MCP turned off deletes the old file, so it never loads.
  const r = manualSync(dir, { ...all, mcp: false }, where);
  assert.ok(!fs.existsSync(path.join(dir, 'shared-mcp.json')));
  const loaded = sync.loadSetup(dir, { mode: 'manual', parts: all, lastSyncedAt: r.at }, where);
  assert.deepEqual(loaded.mcpServers, {});
  assert.deepEqual(loaded.settings.permissions, { allow: ['Bash(ls)'] });
});

test('auto: settings, MCP servers and plugins load live, and CLAUDE.md is an import line', () => {
  const { home, def, pluginDir } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const where = { defaultDir: def, home };
  const result = sync.syncSetup(dir, all, { ...where, mode: 'auto' });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), `${sync.importLine(def)}\n`);
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'review', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'shared-mcp.json')) && !fs.existsSync(path.join(dir, 'shared-settings.json')), 'no snapshots');

  const options = { mode: 'auto', parts: all, lastSyncedAt: null };
  let loaded = sync.loadSetup(dir, options, where);
  assert.deepEqual(loaded.mcpServers, { jira: { command: 'jira' } });
  assert.deepEqual(loaded.plugins, [{ type: 'local', path: pluginDir }]);
  assert.deepEqual(loaded.settings.env, { ENABLE_TOOL_SEARCH: '1' });

  // A change in ~/.claude shows at the next start, with no sync.
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { wiki: { type: 'http', url: 'https://w' } } }));
  loaded = sync.loadSetup(dir, options, where);
  assert.deepEqual(loaded.mcpServers, { wiki: { type: 'http', url: 'https://w' } });
  assert.deepEqual(sync.loadSetup(dir, { ...options, parts: { instructions: true } }, where), { settings: {}, mcpServers: {}, plugins: [], warnings: [] });
});

test('auto never replaces a CLAUDE.md you wrote, and takes back only its own', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const where = { defaultDir: def, home, mode: 'auto' };
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'provider rules');
  const r = sync.syncSetup(dir, all, where);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'provider rules');
  assert.ok(r.warnings.some((w) => /is your own/.test(w)));

  // A copy an earlier manual sync made is the app's: it becomes the import line.
  fs.rmSync(path.join(dir, 'CLAUDE.md'));
  sync.syncSetup(dir, all, { ...where, mode: 'manual' });
  fs.writeFileSync(path.join(def, 'CLAUDE.md'), 'my rules, edited');
  sync.syncSetup(dir, all, where);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), `${sync.importLine(def)}\n`);

  // Instructions turned off: the import line goes.
  sync.syncSetup(dir, { ...all, instructions: false }, where);
  assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')));
});

test('copied folders mirror ~/.claude: deleted entries go, your own stay', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const where = { defaultDir: def, home, mode: 'auto' };
  fs.mkdirSync(path.join(dir, 'skills', 'mine'), { recursive: true });
  fs.mkdirSync(path.join(def, 'skills', 'gone'), { recursive: true });
  sync.syncSetup(dir, { skills: true }, where);
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'gone')));
  fs.rmSync(path.join(def, 'skills', 'gone'), { recursive: true });
  sync.syncSetup(dir, { skills: true }, where);
  assert.ok(!fs.existsSync(path.join(dir, 'skills', 'gone')), 'deleted in ~/.claude, so gone here');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'mine')), 'only the provider had it');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'review')));

  sync.syncSetup(dir, { skills: false }, where);
  assert.ok(!fs.existsSync(path.join(dir, 'skills', 'review')), 'a part turned off takes its copies back');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'mine')));
});

test('an unchanged folder is not copied again', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const where = { defaultDir: def, home, mode: 'auto' };
  sync.syncSetup(dir, { skills: true }, where);
  const copy = path.join(dir, 'skills', 'review', 'SKILL.md');
  fs.writeFileSync(copy, 'touched here');
  sync.syncSetup(dir, { skills: true }, where);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'touched here', 'skipped: ~/.claude did not change');
  const src = path.join(def, 'skills', 'review', 'SKILL.md');
  fs.writeFileSync(src, 'review skill v2');
  const later = Date.now() / 1000 + 5;
  fs.utimesSync(src, later, later);
  sync.syncSetup(dir, { skills: true }, where);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'review skill v2');

  fs.rmSync(path.join(dir, 'skills', 'review'), { recursive: true });
  sync.syncSetup(dir, { skills: true }, where);
  assert.ok(fs.existsSync(copy), 'a copy removed by hand comes back');
});

test('never writes through a link into the default folder', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(def, 'skills'), path.join(dir, 'skills'));
  const before = fs.readdirSync(path.join(def, 'skills')).sort();
  const result = sync.syncSetup(dir, { skills: true }, { defaultDir: def, home });
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0], /already points at your default folder/);
  assert.deepEqual(fs.readdirSync(path.join(def, 'skills')).sort(), before);
});

test('plugin lists an older version copied are set aside, never deleted', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.copyFileSync(path.join(def, 'plugins', 'installed_plugins.json'), path.join(dir, 'plugins', 'installed_plugins.json'));
  fs.writeFileSync(path.join(dir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ own: { installLocation: path.join(dir, 'plugins', 'm') } }));
  sync.syncSetup(dir, { plugins: true }, { defaultDir: def, home });
  assert.ok(!fs.existsSync(path.join(dir, 'plugins', 'installed_plugins.json')));
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'installed_plugins.json.ccd-old')));
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'known_marketplaces.json')), "the provider's own list stays");
});

test('refuses the default folder itself', () => {
  const { home, def } = fakeHome();
  assert.equal(sync.syncSetup(def, all, { defaultDir: def, home }).ok, false);
});

test('older providers move on: shareConnectors on is live with every part, off a snapshot with every part', () => {
  const on = sync.optionsOf({ shareConnectors: true });
  assert.equal(on.mode, 'auto');
  assert.ok(Object.values(on.parts).every(Boolean));
  const off = sync.optionsOf({ shareConnectors: false });
  assert.equal(off.mode, 'manual');
  assert.ok(Object.values(off.parts).every(Boolean));
  assert.equal(off.lastSyncedAt, null, 'nothing loads until a sync');
  assert.equal(sync.optionsOf({}).mode, 'manual');
  const cleaned = sync.cleanOptions({ mode: 'sometimes', parts: { skills: 1, bogus: true } });
  assert.equal(cleaned.mode, 'manual');
  assert.equal(cleaned.parts.skills, true);
  assert.ok(!('bogus' in cleaned.parts));
});

test('an unwritable provider folder gives warnings, never a throw', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o555);
  try {
    let result;
    assert.doesNotThrow(() => {
      result = sync.syncSetup(dir, all, { defaultDir: def, home });
    });
    assert.equal(result.ok, false, 'nothing could be written');
    assert.deepEqual(result.copied, []);
    assert.ok(result.warnings.some((w) => /MCP servers: could not write/.test(w)));
    assert.ok(result.warnings.some((w) => /Settings: could not write/.test(w)));
    assert.ok(result.warnings.some((w) => /Instructions: could not write CLAUDE.md/.test(w)));
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('a folder that cannot be created gives a warning, never a throw', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, () => {
  const { home, def } = fakeHome();
  const locked = path.join(home, 'locked');
  fs.mkdirSync(locked, { mode: 0o555 });
  try {
    const result = sync.syncSetup(path.join(locked, '.claude-gw'), all, { defaultDir: def, home });
    assert.equal(result.ok, false);
    assert.match(result.warnings[0], /Could not create/);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

/**
 * resolveProfile against a fake home and data folder: profiles-store.js reads
 * ~/.claude through os.homedir() and providers.json from CCD_DATA_DIR, so it
 * and profiles.js are loaded fresh with both pointing at temp folders. HOME is read once at
 * load, so it is put back; the data folder is read at each use, so it stays.
 */
function loadProfiles(providers) {
  const { home, def } = fakeHome();
  const data = tmp('ccd-sync-data-');
  fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify(providers(home)));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  process.env.CCD_DATA_DIR = data;
  const files = ['../src/main/profiles-store', '../src/main/profiles'].map((m) => require.resolve(m));
  const forget = () => files.forEach((file) => delete require.cache[file]);
  forget();
  try {
    const [store, profiles] = files.map((file) => require(file));
    return { profiles, store, home, def, data };
  } finally {
    forget();
    process.env.HOME = savedHome;
  }
}

const autoProvider = (home) => [{ id: 'gw', label: 'GW', type: 'claude-ai', configDir: path.join(home, '.claude-gw'), sync: { mode: 'auto', parts: all } }];

test('sync: false builds a provider but copies nothing, even in auto mode', () => {
  const { profiles, home } = loadProfiles(autoProvider);
  const dir = path.join(home, '.claude-gw');
  const resolved = profiles.resolveProfile('gw', { sync: false });
  assert.equal(resolved.env.CLAUDE_CONFIG_DIR, dir);
  assert.ok(!fs.existsSync(dir), 'no folder made, nothing copied');

  profiles.resolveProfile('gw');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'review', 'SKILL.md')), 'a chat start in auto mode does copy');
});

test('an auto sync records when it ran, at most once a minute', () => {
  const { profiles, store, data } = loadProfiles(autoProvider);
  const stored = () => JSON.parse(fs.readFileSync(path.join(data, 'providers.json'), 'utf8'))[0].sync.lastSyncedAt;
  assert.equal(stored(), undefined);
  profiles.resolveProfile('gw');
  const first = stored();
  assert.equal(typeof first, 'number');
  profiles.resolveProfile('gw');
  assert.equal(stored(), first, 'a second start within the minute does not rewrite providers.json');
  assert.equal(store.describeProviders()[0].sync.lastSyncedAt, first);
});

test('resolveProfile hands the SDK your setup live, with nothing written for it', () => {
  const { profiles, home } = loadProfiles(autoProvider);
  const r = profiles.resolveProfile('gw');
  assert.deepEqual(r.mcpServers, { jira: { command: 'jira' } });
  assert.equal(r.plugins.length, 1);
  assert.deepEqual(r.settings.permissions, { allow: ['Bash(ls)'] });
  assert.deepEqual(r.extraArgs, {});
  assert.ok(!fs.existsSync(path.join(home, '.claude-gw', 'shared-mcp.json')));
});

test('a legacy provider: shareConnectors on loads every part live; off loads nothing until a sync', () => {
  const { profiles, home } = loadProfiles((h) => [
    { id: 'on', label: 'On', type: 'claude-ai', configDir: path.join(h, '.claude-on'), shareConnectors: true },
    { id: 'off', label: 'Off', type: 'claude-ai', configDir: path.join(h, '.claude-off'), shareConnectors: false },
  ]);
  const on = profiles.resolveProfile('on');
  assert.deepEqual(on.mcpServers, { jira: { command: 'jira' } });
  assert.ok(fs.existsSync(path.join(home, '.claude-on', 'skills', 'review')));
  assert.equal(fs.readFileSync(path.join(home, '.claude-on', 'CLAUDE.md'), 'utf8').trim(), sync.importLine(path.join(home, '.claude')));

  // Left over from when it shared connectors: never loaded again.
  const off = path.join(home, '.claude-off');
  fs.mkdirSync(off);
  fs.writeFileSync(path.join(off, 'shared-mcp.json'), JSON.stringify({ mcpServers: { old: { command: 'old' } } }));
  const before = profiles.resolveProfile('off');
  assert.deepEqual(before.mcpServers, {});
  assert.deepEqual(before.plugins, []);
  assert.ok(before.warnings.some((w) => /runs without your instructions \(CLAUDE\.md\) and settings/.test(w)), 'one-time notice');
  assert.ok(!profiles.resolveProfile('off').warnings.some((w) => /runs without/.test(w)), 'shown once');

  assert.equal(profiles.syncProvider('off').ok, true);
  const after = profiles.resolveProfile('off');
  assert.deepEqual(after.mcpServers, { jira: { command: 'jira' } });
  assert.equal(fs.readFileSync(path.join(off, 'CLAUDE.md'), 'utf8'), 'my rules');
});

test('a folder named like the default but for case is the default, where the disk ignores case', (t) => {
  const { home, def } = fakeHome();
  const upper = path.join(home, '.Claude');
  if (!fs.existsSync(upper)) return t.skip('this disk keeps case');
  const before = fs.readdirSync(def).sort();
  const r = sync.syncSetup(upper, all, { defaultDir: def, home });
  assert.equal(r.ok, false);
  assert.deepEqual(fs.readdirSync(def).sort(), before, 'nothing written into the default folder');
});

test('a settings copy drops every variable that routes, logs in or picks a cloud', () => {
  for (const key of [
    'ANTHROPIC_BEDROCK_BASE_URL',
    'ANTHROPIC_VERTEX_BASE_URL',
    'ANTHROPIC_FOUNDRY_API_KEY',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'VERTEX_REGION_CLAUDE_SONNET',
    'anthropic_base_url',
    'AWS_PROFILE',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ]) {
    assert.ok(sync.blockedEnv(key), key);
  }
  for (const key of ['ENABLE_TOOL_SEARCH', 'HTTPS_PROXY', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS']) assert.ok(!sync.blockedEnv(key), key);
});

test('auto never writes through a CLAUDE.md that links to yours', { skip: process.platform === 'win32' && 'links need privileges' }, () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(def, 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
  const r = sync.syncSetup(dir, all, { defaultDir: def, home, mode: 'auto' });
  assert.equal(fs.readFileSync(path.join(def, 'CLAUDE.md'), 'utf8'), 'my rules');
  assert.ok(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink());
  assert.ok(r.warnings.some((w) => /link/.test(w)));
});

test('the import line is ~-relative, and the old absolute line is still the app\'s own', () => {
  const { home, def } = fakeHome();
  assert.equal(sync.importLine(def), '@~/.claude/CLAUDE.md');
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), `@${path.join(def, 'CLAUDE.md').split(path.sep).join('/')}\n`);
  sync.syncSetup(dir, all, { defaultDir: def, home, mode: 'auto' });
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '@~/.claude/CLAUDE.md\n');
});

test('copied folders hold what links point at', { skip: process.platform === 'win32' && 'links need privileges' }, () => {
  const { home, def } = fakeHome();
  const real = path.join(home, 'elsewhere');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'SKILL.md'), 'linked skill');
  fs.symlinkSync(real, path.join(def, 'skills', 'linked'));
  fs.symlinkSync(path.join(home, 'nowhere'), path.join(def, 'skills', 'dangling'));
  const dir = path.join(home, '.claude-gw');
  const r = manualSync(dir, all, { defaultDir: def, home });
  assert.equal(r.ok, true);
  assert.ok(!fs.lstatSync(path.join(dir, 'skills', 'linked')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(dir, 'skills', 'linked', 'SKILL.md'), 'utf8'), 'linked skill');
});

test('local-scope MCP servers of the chat folder load live, and win over a user server', () => {
  const { home, def } = fakeHome();
  const cwd = path.join(home, 'repo');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { jira: { command: 'jira' } }, projects: { [cwd]: { mcpServers: { jira: { command: 'local-jira' }, db: { command: 'db' } } }, '/other': { mcpServers: { no: {} } } } }),
  );
  const options = { mode: 'auto', parts: all, lastSyncedAt: null };
  const loaded = sync.loadSetup(path.join(home, '.claude-gw'), options, { defaultDir: def, home, cwd });
  assert.deepEqual(loaded.mcpServers, { jira: { command: 'local-jira' }, db: { command: 'db' } });
  assert.deepEqual(sync.loadSetup(path.join(home, '.claude-gw'), options, { defaultDir: def, home }).mcpServers, { jira: { command: 'jira' } });
});

test('sandbox and disableAllHooks are carried', () => {
  const { home, def } = fakeHome();
  fs.writeFileSync(path.join(def, 'settings.json'), JSON.stringify({ sandbox: { enabled: true }, disableAllHooks: true, model: 'opus' }));
  const loaded = sync.loadSetup(path.join(home, '.claude-gw'), { mode: 'auto', parts: all, lastSyncedAt: null }, { defaultDir: def, home });
  assert.deepEqual(loaded.settings, { sandbox: { enabled: true }, disableAllHooks: true });
});

test('snapshots go when their part is turned off or the provider goes live', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const where = { defaultDir: def, home };
  const mcp = path.join(dir, 'shared-mcp.json');
  const settings = path.join(dir, 'shared-settings.json');
  manualSync(dir, all, where);
  assert.ok(fs.existsSync(mcp) && fs.existsSync(settings));
  manualSync(dir, { ...all, mcp: false }, where);
  assert.ok(!fs.existsSync(mcp) && fs.existsSync(settings));
  manualSync(dir, { ...all, settings: false, plugins: false }, where);
  assert.ok(!fs.existsSync(settings));
  manualSync(dir, all, where);
  sync.syncSetup(dir, all, { ...where, mode: 'auto' });
  assert.ok(!fs.existsSync(mcp) && !fs.existsSync(settings));
});

test('changedSinceSync names the parts of ~/.claude that moved since the last copy', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const where = { defaultDir: def, home };
  manualSync(dir, all, where);
  const options = { mode: 'manual', parts: all, lastSyncedAt: Date.now() };
  assert.deepEqual(sync.changedSinceSync(dir, options, where), []);
  fs.writeFileSync(path.join(def, 'CLAUDE.md'), 'edited');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { wiki: {} } }));
  fs.writeFileSync(path.join(def, 'skills', 'review', 'extra.md'), 'more');
  assert.deepEqual(sync.changedSinceSync(dir, options, where).sort(), ['Instructions', 'MCP servers', 'Skills']);
  assert.deepEqual(sync.changedSinceSync(dir, { ...options, mode: 'auto' }, where), []);
});
