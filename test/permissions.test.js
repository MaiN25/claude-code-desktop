'use strict';
/*
 * Permission rules: checking a rule, changing only the `permissions` key of a
 * settings file, the safe write (stale-read refusal, backup, mode, link), and
 * the listing the sheet draws. Temp folders only, never the real ~/.claude.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-perm-'));
// Backups go to the app's data folder: a temp one, never the real app data.
const data = tmp();
process.env.CCD_DATA_DIR = data;
const P = require('../src/main/permissions');
const backupDir = path.join(data, 'settings-backups');
test.after(() => fs.rmSync(data, { recursive: true, force: true }));
const backupOf = (file) => path.join(backupDir, `${crypto.createHash('sha1').update(path.resolve(file)).digest('hex').slice(0, 12)}-${path.basename(file)}.bak`);

test('the default modes are the SDK\'s PermissionMode values', () => {
  const typings = fs.readFileSync(path.join(__dirname, '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.d.ts'), 'utf8');
  const line = /export declare type PermissionMode = ([^;]+);/.exec(typings)[1];
  const sdk = [...line.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...P.MODES].sort(), sdk);
});

test('a rule is a tool name, or a tool with a specifier, on one line', () => {
  for (const ok of ['Bash', 'Bash(npm test:*)', 'Read(~/notes/**)', 'WebFetch(domain:example.com)', 'mcp__github__get_issue', 'mcp__github__*', 'Agent(Explore)']) {
    assert.equal(P.checkRule(ok), ok);
  }
  assert.equal(P.checkRule('  Bash(ls:*)  '), 'Bash(ls:*)');
  for (const bad of ['', '   ', 'Bash(', 'Bash()', '(ls)', '1Bash', 'Bash(ls)\nRead', 'Bash ls', 'x'.repeat(1001), 42, null]) {
    assert.throws(() => P.checkRule(bad), P.PermissionsError, String(bad).slice(0, 20));
  }
  assert.equal(P.checkMode(''), null);
  assert.equal(P.checkMode('plan'), 'plan');
  assert.throws(() => P.checkMode('yolo'), P.PermissionsError);
  assert.throws(() => P.checkScope('project'), P.PermissionsError);
  assert.throws(() => P.checkScope('managed'), P.PermissionsError);
});

test('a change touches only permissions, and keeps every key in its order', () => {
  const settings = { model: 'x', permissions: { deny: ['WebFetch'], additionalDirectories: ['/a'] }, hooks: { Stop: [] } };
  const added = P.applyChange(settings, { op: 'add', list: 'allow', rule: 'Bash(ls:*)' });
  assert.deepEqual(Object.keys(added), ['model', 'permissions', 'hooks']);
  assert.deepEqual(Object.keys(added.permissions), ['deny', 'additionalDirectories', 'allow']);
  assert.deepEqual(added.permissions.allow, ['Bash(ls:*)']);
  assert.deepEqual(settings.permissions.allow, undefined, 'the input is not changed');

  const removed = P.applyChange(added, { op: 'remove', list: 'deny', rule: 'WebFetch' });
  assert.deepEqual(removed.permissions.deny, []);
  assert.deepEqual(removed.hooks, { Stop: [] });

  const fresh = P.applyChange({ env: { A: '1' } }, { op: 'add', list: 'ask', rule: 'Write' });
  assert.deepEqual(Object.keys(fresh), ['env', 'permissions']);

  const moded = P.applyChange(settings, { op: 'mode', mode: 'acceptEdits' });
  assert.equal(moded.permissions.defaultMode, 'acceptEdits');
  assert.equal(P.applyChange(moded, { op: 'mode', mode: null }).permissions.defaultMode, undefined);
  assert.deepEqual(P.applyChange({}, { op: 'mode', mode: '' }), {}, 'clearing a mode that is not set adds nothing');

  assert.throws(() => P.applyChange(added, { op: 'add', list: 'allow', rule: 'Bash(ls:*)' }), /already/);
  assert.throws(() => P.applyChange(settings, { op: 'remove', list: 'allow', rule: 'Nope' }), /no longer/);
  assert.throws(() => P.applyChange({ permissions: { allow: 'Bash' } }, { op: 'add', list: 'allow', rule: 'Read' }), /not a list/);
  assert.throws(() => P.applyChange({ permissions: [] }, { op: 'add', list: 'allow', rule: 'Read' }), /not an object/);
  assert.throws(() => P.applyChange(settings, { op: 'add', list: 'always', rule: 'Read' }), P.PermissionsError);
  assert.throws(() => P.applyChange(settings, { op: 'mode', mode: 'yolo' }), P.PermissionsError);
});

test('the text keeps the file\'s indent and final newline', () => {
  assert.equal(P.formatSettings({ a: { b: 1 } }, '{\n    "a": 1\n}\n'), '{\n    "a": {\n        "b": 1\n    }\n}\n');
  assert.equal(P.formatSettings({ a: 1 }, '{\n\t"a": 0\n}'), '{\n\t"a": 1\n}');
  assert.equal(P.formatSettings({ a: 1 }, ''), '{\n  "a": 1\n}\n');
  assert.equal(P.formatSettings({ a: 1 }, '﻿{\n  "a": 0\n}\n'), '﻿{\n  "a": 1\n}\n');
});

test('settings paths are built here, for user and local only', () => {
  assert.equal(P.settingsPath('user', { configDir: '/c' }), path.join('/c', 'settings.json'));
  assert.equal(P.settingsPath('local', { cwd: '/w' }), path.join('/w', '.claude', 'settings.local.json'));
  assert.throws(() => P.settingsPath('local', { cwd: 'relative' }), P.PermissionsError);
  assert.throws(() => P.settingsPath('local', {}), P.PermissionsError);
  assert.throws(() => P.settingsPath('project', { cwd: '/w' }), P.PermissionsError);
});

test('a write keeps the rest of the file, its mode and one backup per run', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  const original = '{\n  "model": "opus",\n  "permissions": {\n    "allow": ["Read"]\n  },\n  "env": {"X": "1"}\n}\n';
  fs.writeFileSync(file, original, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const backups = new Set();

  let read = P.readSettingsFile(file);
  const first = P.writeChange(file, { op: 'add', list: 'deny', rule: 'WebFetch' }, read.stamp, { backups });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after, { model: 'opus', permissions: { allow: ['Read'], deny: ['WebFetch'] }, env: { X: '1' } });
  assert.deepEqual(Object.keys(after), ['model', 'permissions', 'env']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const bak = backupOf(file);
  assert.equal(fs.readFileSync(bak, 'utf8'), original);
  assert.equal(fs.statSync(bak).mode & 0o777, 0o600);
  const index = JSON.parse(fs.readFileSync(path.join(backupDir, 'index.json'), 'utf8'));
  assert.equal(index[path.basename(bak).slice(0, 12)], path.resolve(file), 'the index names the original');
  assert.deepEqual(P.readSettingsFile(file).stamp, first.stamp);

  // The second change of the run keeps the first backup.
  P.writeChange(file, { op: 'remove', list: 'allow', rule: 'Read' }, first.stamp, { backups });
  assert.equal(fs.readFileSync(bak, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no backup or temp file next to the settings file');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a write is refused when the file changed since it was read, or does not parse', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"permissions":{"allow":["Read"]}}');
  const read = P.readSettingsFile(file);
  fs.writeFileSync(file, '{"permissions":{"allow":["Read","Edit"]}}');
  assert.throws(() => P.writeChange(file, { op: 'add', list: 'deny', rule: 'Bash' }, read.stamp, { backups: new Set() }), /changed on disk/);
  assert.throws(() => P.writeChange(file, { op: 'add', list: 'deny', rule: 'Bash' }, null, { backups: new Set() }), /changed on disk/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"permissions":{"allow":["Read","Edit"]}}');

  fs.writeFileSync(file, '{ not json');
  const broken = P.readSettingsFile(file);
  assert.equal(broken.settings, null);
  assert.match(broken.error, /not valid JSON/);
  assert.throws(() => P.writeChange(file, { op: 'add', list: 'deny', rule: 'Bash' }, broken.stamp, { backups: new Set() }), /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a missing settings.local.json is created, and one that appeared meanwhile is not overwritten', () => {
  const cwd = tmp();
  const file = P.settingsPath('local', { cwd });
  const read = P.readSettingsFile(file);
  assert.equal(read.exists, false);
  P.writeChange(file, { op: 'add', list: 'allow', rule: 'Bash(npm test:*)' }, read.stamp, { backups: new Set() });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { permissions: { allow: ['Bash(npm test:*)'] } });
  assert.equal(fs.existsSync(backupOf(file)), false, 'nothing to back up');
  assert.throws(() => P.writeChange(file, { op: 'add', list: 'allow', rule: 'Read' }, read.stamp, { backups: new Set() }), /changed on disk/);
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('a linked settings file stays a link, and its target is written', () => {
  const dir = tmp();
  const real = path.join(dir, 'dotfiles-settings.json');
  const link = path.join(dir, 'settings.json');
  fs.writeFileSync(real, '{}\n');
  fs.symlinkSync(real, link);
  P.writeChange(link, { op: 'add', list: 'ask', rule: 'Write' }, P.readSettingsFile(link).stamp, { backups: new Set() });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { permissions: { ask: ['Write'] } });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the listing marks what can change, and takes descriptions and session rules from a running chat', () => {
  const user = { path: '/c/settings.json', exists: true, stamp: { exists: true, hash: 'h', mtimeMs: 1 }, settings: { permissions: { allow: ['Read'], defaultMode: 'plan' } } };
  const local = { path: '/w/.claude/settings.local.json', exists: false, stamp: { exists: false }, settings: {} };
  const resolved = [
    { source: 'project', path: '/w/.claude/settings.json', settings: { permissions: { deny: ['WebFetch'] } } },
    { source: 'managed', settings: { permissions: { deny: ['Bash(rm:*)'] } } },
  ];
  const live = {
    rules: [
      { behavior: 'allow', source: 'userSettings', rule: 'Read', description: { prefix: 'Any use of the ', emphasis: 'Read', suffix: ' tool' } },
      { behavior: 'allow', source: 'session', rule: 'Bash(git status)' },
      { behavior: 'ask', source: 'flagSettings', rule: 'Write' },
      { behavior: 'allow', source: 'command', rule: 'Edit\u200b' },
    ],
  };
  const out = P.collect({ user, local, resolved, shared: { ask: ['Write'] }, live });
  const by = (scope) => out.rules.filter((r) => r.scope === scope);
  assert.equal(by('user')[0].editable, true);
  assert.equal(by('user')[0].description.emphasis, 'Read');
  assert.equal(by('project')[0].editable, false);
  assert.match(by('project')[0].readOnly, /settings\.json/);
  assert.equal(by('managed')[0].rule, 'Bash(rm:*)');
  assert.equal(by('shared')[0].list, 'ask');
  assert.equal(by('shared').length, 1, 'a live flag rule matches the shared one');
  assert.equal(by('session')[0].rule, 'Bash(git status)');
  assert.equal(by('other')[0].display, 'Edit\\u{200b}');
  assert.equal(by('other')[0].rule, 'Edit\u200b');
  assert.equal(out.modes.user, 'plan');
  assert.deepEqual(Object.keys(out.files), ['user', 'local']);
  assert.equal(out.files.local.exists, false);
});
