'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../src/main/config-cli');
const mcp = require('../src/main/mcp-servers');
const plugins = require('../src/main/plugins');
const chats = require('../src/main/chat-refresh');
const { claudeBinary } = require('../src/main/cli-binary');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-config-'));

test('server form checks: names, transports, URLs, env and header pairs', () => {
  assert.throws(() => mcp.checkName('-rf'), cli.ConfigError);
  assert.throws(() => mcp.checkName('a b'), cli.ConfigError);
  assert.throws(() => mcp.checkName('x'.repeat(65)), cli.ConfigError);
  assert.equal(mcp.checkName('git-hub_2.x'), 'git-hub_2.x');

  assert.deepEqual(mcp.serverConfigOf({ command: 'npx', args: ['-y', 'pkg'] }), { type: 'stdio', command: 'npx', args: ['-y', 'pkg'] });
  assert.deepEqual(
    mcp.serverConfigOf({ command: 'node', env: [{ key: 'API_KEY', value: 's3cret' }, { key: '', value: '' }] }),
    { type: 'stdio', command: 'node', args: [], env: { API_KEY: 's3cret' } },
  );
  assert.throws(() => mcp.serverConfigOf({ transport: 'ws', url: 'wss://x' }), /Transport/);
  assert.throws(() => mcp.serverConfigOf({ command: '' }), /command/);
  assert.throws(() => mcp.serverConfigOf({ command: 'a\nb' }), /command/);
  assert.throws(() => mcp.serverConfigOf({ command: 'node', args: ['ok', 'bad\nline'] }), /argument/);
  assert.throws(() => mcp.serverConfigOf({ command: 'node', env: [{ key: 'BAD-KEY', value: 'v' }] }), /not a valid name/);
  assert.throws(() => mcp.serverConfigOf({ command: 'node', env: [{ key: 'K', value: 'x'.repeat(5000) }] }), /at most/);
  assert.throws(() => mcp.serverConfigOf({ command: 'node', headers: { A: 'b' } }), /http and sse/);
  const many = Array.from({ length: 33 }, (_, i) => ({ key: `K${i}`, value: 'v' }));
  assert.throws(() => mcp.serverConfigOf({ command: 'node', env: many }), /at most 32/);

  assert.deepEqual(mcp.serverConfigOf({ transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } }), {
    type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' },
  });
  assert.throws(() => mcp.serverConfigOf({ transport: 'http', url: 'file:///etc/passwd' }), /https/);
  assert.throws(() => mcp.serverConfigOf({ transport: 'sse', url: 'not a url' }), /valid URL/);
  assert.throws(() => mcp.serverConfigOf({ transport: 'http', url: 'https://x', env: { A: 'b' } }), /stdio/);
});

test('plugin ids and marketplace sources are checked', () => {
  assert.equal(plugins.checkPluginId('hello@market'), 'hello@market');
  assert.equal(plugins.checkPluginId('hello'), 'hello');
  for (const bad of ['--yes', 'a b', 'a@b@c', '', '@x']) assert.throws(() => plugins.checkPluginId(bad), cli.ConfigError);
  assert.equal(plugins.checkMarketplaceSource('anthropics/claude-plugins'), 'anthropics/claude-plugins');
  assert.equal(plugins.checkMarketplaceSource('https://example.com/m.git'), 'https://example.com/m.git');
  assert.equal(plugins.checkMarketplaceSource(os.tmpdir()), os.tmpdir());
  for (const bad of ['--scope', 'file:///x', 'relative/dir/x', path.join(os.tmpdir(), 'nope-ccd-missing')]) {
    assert.throws(() => plugins.checkMarketplaceSource(bad), cli.ConfigError, bad);
  }
});

test('servers are read by scope and described without secret values', () => {
  const dir = tmp();
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd);
  const mainFile = path.join(dir, '.claude.json');
  fs.writeFileSync(mainFile, JSON.stringify({
    oauthAccount: { emailAddress: 'x' },
    mcpServers: { u: { type: 'stdio', command: '/usr/bin/node', args: ['--token', 'abc'], env: { TOKEN: 'abc' } } },
    projects: { [cwd]: { mcpServers: { l: { type: 'http', url: 'https://u:p@h.example/mcp?key=abc', headers: { Authorization: 'Bearer abc' } } } } },
  }));
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { p: { type: 'sse', url: 'https://s.example/sse' } } }));
  const servers = mcp.readServers(mainFile, cwd);
  assert.deepEqual(servers.map((s) => [s.name, s.scope, s.type]), [['u', 'user', 'stdio'], ['l', 'local', 'http'], ['p', 'project', 'sse']]);
  assert.equal(servers[0].address, 'node');
  assert.equal(servers[0].argCount, 2);
  assert.deepEqual(servers[0].envKeys, ['TOKEN']);
  assert.equal(servers[1].address, 'https://h.example/mcp');
  assert.deepEqual(servers[1].headerKeys, ['Authorization']);
  assert.ok(!JSON.stringify(servers).includes('abc'), 'no secret value leaves');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mcp list output parses into names and statuses, without targets or replies', () => {
  const out = [
    'Checking MCP server health…',
    '',
    't1: echo hi - - Not checked (folder not trusted; run `claude` here)',
    't3: https://example.com/sse (SSE) - ⏸ Pending approval (run `claude` to approve)',
    't2: https://example.com/mcp?k=secret (HTTP) - ✘ Failed to connect — HTTP 405: <html>secret</html>',
    'gh: npx -y server - ✓ Connected',
    'plugin:x:y: node a.js - ! Needs authentication',
  ].join('\n');
  const parsed = mcp.parseMcpList(out);
  assert.deepEqual(parsed.map((p) => [p.name, p.status]), [
    ['t1', 'not-checked'], ['t3', 'pending'], ['t2', 'failed'], ['gh', 'connected'], ['plugin:x:y', 'needs-auth'],
  ]);
  assert.equal(parsed[2].detail, 'Failed to connect');
  assert.ok(!JSON.stringify(parsed).includes('secret'));
});

test('commands run without a shell, and secrets go on stdin, never argv or errors', async () => {
  const calls = [];
  const run = async (binary, args, opts) => {
    calls.push({ binary, args, input: opts.input, env: opts.env });
    if (args[0] === 'mcp' && args[1] === 'add-json' && args.includes('bad')) return { code: 1, stdout: '', stderr: 'Invalid config {"env":{"API_KEY":"s3cret-value"}}' };
    if (args[0] === 'plugin' && args[1] === 'list') return { code: 0, stdout: JSON.stringify([{ id: 'a@m', scope: 'user', enabled: true }]), stderr: '' };
    if (args[0] === 'plugin' && args[1] === 'marketplace') return { code: 0, stdout: '[]', stderr: '' };
    if (args[1] === 'install') return { code: 1, stdout: '{"outcome":"failed","message":"Plugin \\"z\\" not found"}', stderr: '' };
    return { code: 0, stdout: '{"outcome":"ok"}', stderr: '' };
  };
  const call = cli.caller({ binary: () => '/bin/claude', run });
  const target = { configDir: '/x', env: { CLAUDE_CONFIG_DIR: '/x' } };

  await mcp.addServer(call, target, { name: 'plain', command: 'npx', args: ['srv'] });
  assert.deepEqual(calls[0].args.slice(0, 5), ['mcp', 'add-json', '-s', 'user', 'plain']);
  assert.deepEqual(JSON.parse(calls[0].args[5]), { type: 'stdio', command: 'npx', args: ['srv'] });
  assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, '/x');

  await mcp.addServer(call, target, { name: 'withkey', scope: 'local', command: 'npx', env: [{ key: 'API_KEY', value: 's3cret-value' }] });
  assert.deepEqual(calls[1].args, ['mcp', 'add-json', '-s', 'local', 'withkey', '-']);
  assert.ok(calls[1].input.includes('s3cret-value'));
  assert.ok(!calls[1].args.join(' ').includes('s3cret'));

  await assert.rejects(mcp.addServer(call, target, { name: 'bad', command: 'x', env: { API_KEY: 's3cret-value' } }), (err) => {
    assert.ok(!err.message.includes('s3cret-value'), err.message);
    return true;
  });

  await mcp.removeServer(call, target, { name: 'plain', scope: 'project' });
  assert.deepEqual(calls.at(-1).args, ['mcp', 'remove', 'plain', '-s', 'project']);

  await assert.rejects(plugins.installPlugin(call, target, { id: 'z@m' }), /not found/);
  await assert.rejects(plugins.setPluginEnabled(call, target, { id: 'other@m', enabled: false }), /not installed/);
  await plugins.setPluginEnabled(call, target, { id: 'a@m', scope: 'user', enabled: false });
  assert.deepEqual(calls.at(-1).args, ['plugin', 'disable', '--json', '-s', 'user', 'a@m']);
  await assert.rejects(plugins.uninstallPlugin(call, target, { id: 'x@builtin' }), /Built-in/);
  await assert.rejects(mcp.addServer(call, target, { name: '--help', command: 'x' }), cli.ConfigError);
});

test('a refresh adds, drops and reloads through the chat query', async () => {
  const log = [];
  const query = {
    setMcpServers: async (m) => (log.push(['set', Object.keys(m)]), { added: [], removed: [], errors: {} }),
    toggleMcpServer: async (n, on) => log.push(['toggle', n, on]),
    reloadPlugins: async (o) => log.push(['reload', o]),
  };
  const conv = { query };
  assert.equal((await chats.refreshChat(conv, { kind: 'server-added', name: 'a', config: { command: 'x' } })).ok, true);
  await chats.refreshChat(conv, { kind: 'server-added', name: 'b', config: { command: 'y' } });
  await chats.refreshChat(conv, { kind: 'server-removed', name: 'a' });
  await chats.refreshChat(conv, { kind: 'server-removed', name: 'other' });
  await chats.refreshChat(conv, { kind: 'plugins', plugins: [{ type: 'local', path: '/abs/p' }, { type: 'local', path: 'rel' }] });
  assert.deepEqual(log, [
    ['set', ['a']],
    ['set', ['a', 'b']],
    ['set', ['b']],
    ['toggle', 'other', false],
    ['reload', { refuseIfBusy: true, addPlugins: [{ type: 'local', path: '/abs/p' }] }],
  ]);
  const busy = { query: { reloadPlugins: async () => { throw Object.assign(new Error('busy'), { errorCode: 'reload_plugins_busy' }); } } };
  assert.match((await chats.refreshChat(busy, { kind: 'plugins' })).note, /busy/);
  assert.equal((await chats.refreshChat({}, { kind: 'plugins' })).ok, false);
});

test('a change reaches chats on its folder, or live from ~/.claude', () => {
  const home = require('../src/main/profiles-store').DEFAULT_CONFIG_DIR;
  const own = { chatDir: '/p/own', chatCwd: '/w', live: { mcp: false, plugins: false } };
  const live = { chatDir: '/p/live', chatCwd: '/w', live: { mcp: true, plugins: true } };
  assert.equal(chats.reaches(own, { targetDir: '/p/own', cwd: '/w', scope: 'user', part: 'mcp' }), true);
  assert.equal(chats.reaches(own, { targetDir: home, cwd: '/w', scope: 'user', part: 'mcp' }), false);
  assert.equal(chats.reaches(live, { targetDir: home, cwd: '/w', scope: 'user', part: 'mcp' }), true);
  assert.equal(chats.reaches(live, { targetDir: home, cwd: '/w', scope: 'local', part: 'mcp' }), false, 'only user servers load live');
  assert.equal(chats.reaches(live, { targetDir: home, cwd: '/w', scope: 'user', part: 'plugins' }), true);
  assert.equal(chats.reaches(own, { targetDir: '/p/own', cwd: '/elsewhere', scope: 'project', part: 'mcp' }), false);
  assert.deepEqual(chats.liveParts({ sync: { mode: 'auto', parts: { mcp: true, plugins: false } } }), { mcp: true, plugins: false });
  assert.deepEqual(chats.liveParts({ sync: { mode: 'manual', parts: { mcp: true, plugins: true } } }), { mcp: false, plugins: false });
});

// The real bundled binary, on a throwaway config folder only.
const binary = claudeBinary();
test('end to end with the bundled binary on a temp CLAUDE_CONFIG_DIR', { skip: !binary && 'no bundled binary', timeout: 120_000 }, async () => {
  const dir = tmp();
  const configDir = path.join(dir, 'config');
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(configDir);
  fs.mkdirSync(cwd);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  delete env.ANTHROPIC_API_KEY;
  const target = { configDir, env };
  const call = cli.caller({ binary: () => binary });
  try {
    await mcp.addServer(call, target, { cwd, name: 'echoer', command: 'echo', args: ['hi'] });
    await mcp.addServer(call, target, { cwd, name: 'web', scope: 'local', transport: 'http', url: 'https://example.invalid/mcp' });
    let servers = mcp.listServers(target, { cwd });
    assert.deepEqual(servers.map((s) => [s.name, s.scope]).sort(), [['echoer', 'user'], ['web', 'local']]);
    await mcp.removeServer(call, target, { cwd, name: 'echoer', scope: 'user' });
    servers = mcp.listServers(target, { cwd });
    assert.deepEqual(servers.map((s) => s.name), ['web']);
    await assert.rejects(mcp.removeServer(call, target, { cwd, name: 'missing' }), /missing/);

    // A local marketplace with one plugin: add, install, turn off, uninstall.
    const mkt = path.join(dir, 'mkt');
    fs.mkdirSync(path.join(mkt, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(mkt, 'plugins', 'hello', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(mkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'ccdtest', owner: { name: 't' }, plugins: [{ name: 'hello', source: './plugins/hello' }] }));
    fs.writeFileSync(path.join(mkt, 'plugins', 'hello', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hello', version: '0.1.0' }));
    assert.equal((await plugins.addMarketplace(call, target, { cwd, source: mkt })).name, 'ccdtest');
    await plugins.installPlugin(call, target, { cwd, id: 'hello@ccdtest' });
    let list = await plugins.listPlugins(call, target, { cwd });
    assert.equal(list.installed.find((p) => p.id === 'hello@ccdtest')?.enabled, true);
    assert.ok(list.marketplaces.some((m) => m.name === 'ccdtest'));
    await plugins.setPluginEnabled(call, target, { cwd, id: 'hello@ccdtest', scope: 'user', enabled: false });
    list = await plugins.listPlugins(call, target, { cwd });
    assert.equal(list.installed.find((p) => p.id === 'hello@ccdtest')?.enabled, false);
    await plugins.uninstallPlugin(call, target, { cwd, id: 'hello@ccdtest', scope: 'user' });
    list = await plugins.listPlugins(call, target, { cwd });
    assert.ok(!list.installed.some((p) => p.id === 'hello@ccdtest'));
    await plugins.removeMarketplace(call, target, { cwd, name: 'ccdtest' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
