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
  fs.mkdirSync(path.join(def, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(def, 'plugins', 'installed_plugins.json'), '{"plugins":{}}');
  fs.writeFileSync(
    path.join(def, 'settings.json'),
    JSON.stringify({
      model: 'opus',
      enabledPlugins: { a: true },
      permissions: { allow: ['Bash(ls)'] },
      env: { ENABLE_TOOL_SEARCH: '1', ANTHROPIC_BASE_URL: 'https://elsewhere', AWS_PROFILE: 'x' },
    }),
  );
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { jira: { command: 'jira' } }, oauthAccount: { email: 'x' } }));
  return { home, def };
}

const all = Object.fromEntries(sync.PARTS.map((p) => [p.id, true]));

test('copies every chosen part and loads it through flags', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  const result = sync.syncSetup(dir, all, { defaultDir: def, home });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'my rules');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'review', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'skills', '.trash')), 'hidden entries stay behind');
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'installed_plugins.json')));

  const { extraArgs, settings } = sync.syncedFlags(dir, all);
  assert.equal(extraArgs['mcp-config'], path.join(dir, 'shared-mcp.json'));
  const mcp = JSON.parse(fs.readFileSync(extraArgs['mcp-config'], 'utf8'));
  assert.deepEqual(mcp, { mcpServers: { jira: { command: 'jira' } } }, 'only servers, never the account');
  assert.deepEqual(settings.enabledPlugins, { a: true });
  assert.deepEqual(settings.permissions, { allow: ['Bash(ls)'] });
  assert.deepEqual(settings.env, { ENABLE_TOOL_SEARCH: '1' }, 'routing and cloud env is never carried');
  assert.ok(!('model' in settings));
});

test('only the chosen parts are copied and loaded', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  sync.syncSetup(dir, { instructions: true }, { defaultDir: def, home });
  assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'skills')));
  assert.deepEqual(sync.syncedFlags(dir, { instructions: true }), { extraArgs: {}, settings: {} });
});

test('a copy is additive: what only the provider has stays', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(path.join(dir, 'skills', 'mine'), { recursive: true });
  sync.syncSetup(dir, { skills: true }, { defaultDir: def, home });
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'mine')));
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'review')));
});

test('never writes through a link into the default folder', () => {
  const { home, def } = fakeHome();
  const dir = path.join(home, '.claude-gw');
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(def, 'plugins'), path.join(dir, 'plugins'));
  const before = fs.readFileSync(path.join(def, 'plugins', 'installed_plugins.json'), 'utf8');
  const result = sync.syncSetup(dir, { plugins: true }, { defaultDir: def, home });
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0], /already points at your default folder/);
  assert.equal(fs.readFileSync(path.join(def, 'plugins', 'installed_plugins.json'), 'utf8'), before);
});

test('refuses the default folder itself', () => {
  const { home, def } = fakeHome();
  assert.equal(sync.syncSetup(def, all, { defaultDir: def, home }).ok, false);
});

test('older providers keep what shareConnectors did; new ones start manual with every part', () => {
  assert.deepEqual(sync.optionsOf({ shareConnectors: true }).parts.mcp, true);
  assert.equal(sync.optionsOf({ shareConnectors: true }).mode, 'auto');
  assert.equal(sync.optionsOf({ shareConnectors: true }).parts.instructions, false);
  assert.equal(sync.optionsOf({}).mode, 'manual');
  assert.ok(Object.values(sync.optionsOf({}).parts).every(Boolean));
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
    assert.ok(result.warnings.some((w) => /Instructions: could not copy/.test(w)));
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
 * resolveProfile against a fake home and data folder: profiles.js reads
 * ~/.claude through os.homedir() and providers.json from CCD_DATA_DIR, so it
 * is loaded fresh with both pointing at temp folders. HOME is read once at
 * load, so it is put back; the data folder is read at each use, so it stays.
 */
function loadProfiles(providers) {
  const { home, def } = fakeHome();
  const data = tmp('ccd-sync-data-');
  fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify(providers(home)));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  process.env.CCD_DATA_DIR = data;
  const file = require.resolve('../src/main/profiles');
  delete require.cache[file];
  try {
    return { profiles: require(file), home, def, data };
  } finally {
    delete require.cache[file];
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
  const { profiles, data } = loadProfiles(autoProvider);
  const stored = () => JSON.parse(fs.readFileSync(path.join(data, 'providers.json'), 'utf8'))[0].sync.lastSyncedAt;
  assert.equal(stored(), undefined);
  profiles.resolveProfile('gw');
  const first = stored();
  assert.equal(typeof first, 'number');
  profiles.resolveProfile('gw');
  assert.equal(stored(), first, 'a second start within the minute does not rewrite providers.json');
  assert.equal(profiles.describeProviders()[0].sync.lastSyncedAt, first);
});
