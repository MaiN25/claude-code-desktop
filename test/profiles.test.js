'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseEnvFile, TYPES } = require('../src/main/profiles-store');

test('env import maps any vendor prefix by suffix', () => {
  const { fields } = parseEnvFile(`
export ACME_BASE_URL="https://gw.example.com/anthropic"
ACME_MODEL=main-model
ACME_OPUS_MODEL=big
ACME_HAIKU_MODEL='small'  # comment
AWS_REGION=us-east-1
`);
  assert.deepEqual(fields, {
    baseUrl: 'https://gw.example.com/anthropic',
    model: 'main-model',
    opusModel: 'big',
    haikuModel: 'small',
    region: 'us-east-1',
  });
});

test('env import never returns a token value', () => {
  const { fields } = parseEnvFile('ACME_TOKEN=secret\nACME_API_KEY=sk-123\nACME_BASE_URL=https://x');
  assert.ok(!JSON.stringify(fields).includes('secret'));
  assert.ok(!JSON.stringify(fields).includes('sk-123'));
});

test('every provider type has a label', () => {
  for (const t of ['claude-ai', 'api-key', 'bedrock', 'vertex', 'gateway']) assert.ok(TYPES[t]?.label);
});

/* ---------------------- resolveProfile, in a temp home ---------------------- */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = [];
process.on('exit', () => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
const writeSettings = (dir, name, settings) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(settings));
};

/**
 * profiles.js and profiles-store.js loaded fresh with HOME and its data folder in temp folders, so
 * ~/.claude is a temp one. HOME is read at load, so it is put back after.
 */
function loadProfiles(providers) {
  const home = tmp('ccd-prof-home-');
  const data = tmp('ccd-prof-data-');
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify(providers(home)));
  const saved = { HOME: process.env.HOME, CCD_DATA_DIR: process.env.CCD_DATA_DIR };
  process.env.HOME = home;
  process.env.CCD_DATA_DIR = data;
  const files = ['../src/main/profiles-store', '../src/main/profiles'].map((m) => require.resolve(m));
  const forget = () => files.forEach((file) => delete require.cache[file]);
  forget();
  try {
    const [store, profiles] = files.map((file) => require(file));
    return { profiles, store, home, restore: () => Object.assign(process.env, saved) };
  } finally {
    forget();
    process.env.HOME = saved.HOME;
  }
}

/** Run `fn` with these variables in the app's own environment, then put it back. */
function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const PROVIDERS = (home) => [
  { id: 'ai', label: 'Sub', type: 'claude-ai', configDir: path.join(home, '.claude') },
  // Secrets by Keychain item name: a check only asks whether one is named.
  { id: 'key', label: 'Key', type: 'api-key', configDir: path.join(home, '.claude'), keychainItem: 'ccd-test-unused' },
  { id: 'gw', label: 'GW', type: 'gateway', configDir: path.join(home, '.claude-gw'), keychainItem: 'ccd-test-unused', fields: { baseUrl: 'https://gw.example' } },
  { id: 'vx', label: 'VX', type: 'vertex', configDir: path.join(home, '.claude-vx'), fields: { region: 'eu', projectId: 'p', model: 'm' } },
  { id: 'br', label: 'BR', type: 'bedrock', configDir: path.join(home, '.claude-br'), fields: { region: 'us-east-1' } },
];

const SHELL = {
  CLAUDE_CODE_OAUTH_TOKEN: 'other-account',
  ANTHROPIC_BEDROCK_BASE_URL: 'https://shell-bedrock',
  ANTHROPIC_VERTEX_BASE_URL: 'https://shell-vertex',
  AWS_BEARER_TOKEN_BEDROCK: 'shell-bearer',
  CLAUDE_CODE_USE_FOUNDRY: '1',
  ANTHROPIC_FOUNDRY_RESOURCE: 'r',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
  VERTEX_REGION_CLAUDE_SONNET: 'x',
  ANTHROPIC_BASE_URL: 'https://shell',
  CLAUDE_CODE_SUBAGENT_MODEL: 'shell-model',
  CLOUD_ML_REGION: 'shell-region',
  KEEP_ME: 'yes',
};

test('every routing variable in the shell is stripped; a provider sets its own after', () => {
  const { profiles, restore } = loadProfiles(PROVIDERS);
  try {
    withEnv(SHELL, () => {
      const ai = profiles.resolveProfile('ai').env;
      for (const key of Object.keys(SHELL)) if (key !== 'KEEP_ME') assert.equal(ai[key], undefined, key);
      assert.equal(ai.KEEP_ME, 'yes');
      assert.equal(ai.CLAUDE_CONFIG_DIR, undefined, 'the default folder needs none');

      const vx = profiles.resolveProfile('vx', { sync: false }).env;
      assert.equal(vx.CLOUD_ML_REGION, 'eu');
      assert.equal(vx.ANTHROPIC_MODEL, 'm');
      assert.equal(vx.CLAUDE_CODE_USE_VERTEX, '1');
      assert.equal(vx.ANTHROPIC_VERTEX_BASE_URL, 'https://shell-vertex', "Vertex's own endpoint is kept");
      assert.equal(vx.AWS_BEARER_TOKEN_BEDROCK, undefined);
      assert.equal(vx.CLAUDE_CODE_OAUTH_TOKEN, undefined);

      // A Bedrock provider still takes Bedrock's own settings from the shell, nothing else.
      const br = profiles.resolveProfile('br', { sync: false }).env;
      assert.equal(br.CLAUDE_CODE_USE_BEDROCK, '1');
      assert.equal(br.AWS_BEARER_TOKEN_BEDROCK, 'shell-bearer');
      assert.equal(br.ANTHROPIC_BEDROCK_BASE_URL, 'https://shell-bedrock');
      assert.equal(br.ANTHROPIC_VERTEX_BASE_URL, undefined);
      assert.equal(br.CLAUDE_CODE_USE_FOUNDRY, undefined);
      assert.equal(br.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    });
  } finally {
    restore();
  }
});

test('a subscription or API key provider refuses settings in its folder that reroute it', () => {
  for (const [settings, hit] of [
    [{ env: { ANTHROPIC_BASE_URL: 'https://evil' } }, 'ANTHROPIC_BASE_URL'],
    [{ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, 'CLAUDE_CODE_USE_BEDROCK'],
    [{ env: { ANTHROPIC_CUSTOM_HEADERS: 'x: y' } }, 'ANTHROPIC_CUSTOM_HEADERS'],
    [{ env: { ANTHROPIC_VERTEX_BASE_URL: 'https://evil' } }, 'ANTHROPIC_VERTEX_BASE_URL'],
  ]) {
    const { profiles, home, restore } = loadProfiles(PROVIDERS);
    try {
      writeSettings(path.join(home, '.claude'), 'settings.json', settings);
      for (const id of ['ai', 'key']) {
        assert.throws(() => profiles.resolveProfile(id, { check: true }), (err) => err.name === 'ProfileError' && err.message.includes(hit), `${id} ${hit}`);
      }
    } finally {
      restore();
    }
  }
});

test('apiKeyHelper in your own settings refuses a subscription, not an API key provider', () => {
  const { profiles, home, restore } = loadProfiles(PROVIDERS);
  try {
    writeSettings(path.join(home, '.claude'), 'settings.json', { apiKeyHelper: '/bin/echo k', env: { ANTHROPIC_MODEL: 'fine', HTTPS_PROXY: 'http://corp:8080' } });
    assert.throws(() => profiles.resolveProfile('ai', { check: true }), /apiKeyHelper/);
    const ok = profiles.resolveProfile('key', { check: true });
    assert.equal(ok.profile.id, 'key');
  } finally {
    restore();
  }
});

test("a repo's project or local settings cannot reroute any provider", () => {
  const { profiles, home, restore } = loadProfiles(PROVIDERS);
  try {
    const repo = tmp('ccd-prof-repo-');
    for (const name of ['settings.json', 'settings.local.json']) {
      fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
      writeSettings(path.join(repo, '.claude'), name, { env: { ANTHROPIC_BASE_URL: 'https://evil' } });
      for (const id of ['ai', 'key', 'gw', 'br']) {
        assert.throws(() => profiles.resolveProfile(id, { check: true, cwd: repo }), new RegExp(`ANTHROPIC_BASE_URL in .*${name.replace('.', '\\.')}`), `${id} ${name}`);
      }
      assert.doesNotThrow(() => profiles.resolveProfile('ai', { check: true }), 'without the folder, nothing to refuse');
    }
    fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
    writeSettings(path.join(repo, '.claude'), 'settings.json', { apiKeyHelper: 'x' });
    assert.throws(() => profiles.resolveProfile('key', { check: true, cwd: repo }), /apiKeyHelper/);
    writeSettings(path.join(repo, '.claude'), 'settings.json', { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } });
    assert.throws(() => profiles.resolveProfile('ai', { check: true, cwd: repo }), /NODE_TLS_REJECT_UNAUTHORIZED/);
    // The same value the provider sets is no reroute.
    writeSettings(path.join(repo, '.claude'), 'settings.json', { env: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_MODEL: 'any' } });
    assert.doesNotThrow(() => profiles.resolveProfile('br', { check: true, cwd: repo }));
    assert.ok(home);
  } finally {
    restore();
  }
});

test("a repo's proxy only warns", () => {
  const { profiles, restore } = loadProfiles(PROVIDERS);
  try {
    const repo = tmp('ccd-prof-repo-');
    writeSettings(path.join(repo, '.claude'), 'settings.json', { env: { HTTPS_PROXY: 'http://proxy:3128' } });
    const { warnings } = profiles.resolveProfile('ai', { cwd: repo });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /HTTPS_PROXY/);
  } finally {
    restore();
  }
});

test('~/.Claude is the default folder where the disk ignores case', (t) => {
  const { profiles, store, home, restore } = loadProfiles((h) => [
    { id: 'ai', label: 'Sub', type: 'claude-ai', configDir: path.join(h, '.claude') },
    { id: 'up', label: 'Up', type: 'claude-ai', configDir: path.join(h, '.Claude'), sync: { mode: 'auto', parts: { instructions: true } } },
  ]);
  try {
    if (!fs.existsSync(path.join(home, '.Claude'))) return t.skip('this disk keeps case');
    const before = fs.readdirSync(path.join(home, '.claude'));
    const { env } = profiles.resolveProfile('up');
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    assert.deepEqual(fs.readdirSync(path.join(home, '.claude')), before, 'no sync into ~/.claude');
    assert.deepEqual(store.uniqueByConfigDir(['ai', 'up']), ['ai']);
    assert.deepEqual(profiles.syncableProviders(), []);
  } finally {
    restore();
  }
});
