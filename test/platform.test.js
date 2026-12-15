'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const platform = require('../src/main/platform');
const Paths = require('../src/renderer/paths');

const made = [];
process.on('exit', () => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test('app data and cache folders follow each platform', () => {
  const winEnv = { APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
  assert.equal(platform.appDataRoot({ platform: 'darwin', home: '/Users/a' }), '/Users/a/Library/Application Support');
  assert.equal(platform.appDataRoot({ platform: 'win32', env: winEnv }), winEnv.APPDATA);
  assert.equal(platform.appDataRoot({ platform: 'linux', env: {}, home: '/home/a' }), '/home/a/.config');
  assert.match(platform.fallbackDataDir({ platform: 'win32', env: winEnv }), /Roaming.Claude Code$/);
  assert.match(platform.cacheRoot({ platform: 'win32', env: winEnv }), /AppData.Local.ClaudeCodeDesktop$/);
  assert.equal(platform.cacheRoot({ platform: 'darwin', home: '/Users/a' }), '/Users/a/Library/Caches/ClaudeCodeDesktop');
});

test('one data folder for every module: CCD_DATA_DIR first, else the usual place', () => {
  assert.equal(platform.dataDir({ env: { CCD_DATA_DIR: '/tmp/ccd-x' } }), '/tmp/ccd-x');
  // Outside Electron there is no userData, so the OS's own place is used.
  assert.equal(platform.dataDir({ env: {} }), platform.fallbackDataDir({ env: {} }));
});

test('folder size is counted without du on Windows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-size-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'one'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(dir, 'a', 'b', 'two'), 'y'.repeat(500));
  assert.equal(await platform.dirSize(dir, { platform: 'win32' }), 1500);
  assert.equal(await platform.dirSize(path.join(dir, 'missing'), { platform: 'win32' }), null);
});

test('a pid is matched to its recorded command on each platform', () => {
  const tasklist = () => '"claude.exe","4321","Console","1","120,000 K"\r\n';
  assert.equal(platform.processCommand(4321, { platform: 'win32', run: tasklist }), 'claude.exe');
  // No match: tasklist prints an INFO line instead of a row.
  assert.equal(platform.processCommand(1, { platform: 'win32', run: () => 'INFO: No tasks are running.' }), '');
  assert.equal(platform.sameProcess('C:\\app\\resources\\claude.exe', 'CLAUDE.EXE', { platform: 'win32' }), true);
  assert.equal(platform.sameProcess('C:\\app\\claude.exe', 'node.exe', { platform: 'win32' }), false);
  assert.equal(platform.sameProcess('/x/claude', '/x/claude --print', { platform: 'darwin' }), true);
  assert.equal(platform.sameProcess('', 'anything', { platform: 'darwin' }), false);
});

test('Windows stops a process tree with taskkill', () => {
  const calls = [];
  platform.taskkillTree(77, { force: true, run: (cmd, args) => calls.push([cmd, ...args]) });
  assert.deepEqual(calls, [['taskkill', '/PID', '77', '/T', '/F']]);
});

test('the sign-in terminal passes the config folder safely', () => {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { unref() {} };
  };
  const shown = platform.openSignInTerminal({
    platform: 'win32',
    configDir: 'C:\\Users\\a\\.claude-work & calc',
    isDefault: false,
    exe: 'C:\\Program Files\\Claude Code\\claude.exe',
    run,
  });
  assert.equal(calls[0].cmd, 'cmd.exe');
  // The folder goes in the environment, never on the cmd line.
  assert.ok(!calls[0].args.join(' ').includes('calc'));
  assert.equal(calls[0].opts.env.CLAUDE_CONFIG_DIR, 'C:\\Users\\a\\.claude-work & calc');
  assert.match(shown, /auth login$/);

  const mac = [];
  const cmd = platform.openSignInTerminal({ platform: 'darwin', configDir: "/Users/a/it's", isDefault: false, run: (...a) => mac.push(a) });
  assert.equal(cmd, "CLAUDE_CONFIG_DIR='/Users/a/it'\\''s' claude auth login");
  assert.equal(mac[0][0], 'osascript');
});

test('Git Bash is found in the usual places or next to git', () => {
  const env = { ProgramFiles: 'C:\\Program Files' };
  const std = 'C:\\Program Files\\Git\\bin\\bash.exe';
  assert.equal(platform.gitBashPath({ env, exists: (p) => p === std, run: () => '' }), std);
  const scoop = 'D:\\tools\\Git\\bin\\bash.exe';
  const found = platform.gitBashPath({ env: {}, exists: (p) => p === scoop, run: () => 'D:\\tools\\Git\\cmd\\git.exe\r\n' });
  assert.equal(found, scoop);
  assert.equal(platform.gitBashPath({ env: {}, exists: () => false, run: () => { throw new Error('no git'); } }), null);
});

test('renderer paths split on either separator', () => {
  assert.equal(Paths.baseName('C:\\Users\\a\\code\\app'), 'app');
  assert.equal(Paths.baseName('/Users/a/code/app/'), 'app');
  assert.deepEqual(Paths.pathParts('C:\\x/y'), ['C:', 'x', 'y']);
  assert.equal(Paths.projectRootOf('C:\\code\\app\\.claude\\worktrees\\fix-1'), 'C:\\code\\app');
  assert.equal(Paths.worktreeNameOf('C:\\code\\app\\.claude\\worktrees\\fix-1'), 'fix-1');
  assert.equal(Paths.worktreeNameOf('/code/app/.claude/worktrees/fix-1'), 'fix-1');
  assert.equal(Paths.worktreeNameOf('/code/app'), null);
  assert.equal(Paths.tildeOf('C:\\Users\\a\\code', 'C:\\Users\\a'), '~\\code');
  assert.equal(Paths.shortPathOf('~\\code\\team\\app'), '…\\team\\app');
  assert.equal(Paths.shortPathOf('~/code/team/app'), '…/team/app');
});

test('shortcut labels read Ctrl and Alt off a Mac', () => {
  assert.equal(Paths.keyLabel('Stop (⌘.)', false), 'Stop (Ctrl+.)');
  assert.equal(Paths.keyLabel('Theme (⌘⇧L)', false), 'Theme (Ctrl+Shift+L)');
  assert.equal(Paths.keyLabel('Collapse all (⌥⌘←)', false), 'Collapse all (Ctrl+Alt+←)');
  assert.equal(Paths.keyLabel('steps (⌥⌘[) · ⌥-click to expand', false), 'steps (Ctrl+Alt+[) · Alt-click to expand');
  assert.equal(Paths.keyLabel('Stop (⌘.)', true), 'Stop (⌘.)');
  assert.equal(Paths.isMac('MacIntel'), true);
  assert.equal(Paths.isMac('Win32'), false);
});

test('Windows finds what an exited process left running by its parent pid', async () => {
  const started = 1_700_000_000_000;
  const out = `1200,${started + 500}\r\n1300,${started - 60_000}\r\nnoise\r\n1400,${started + 9000}\r\n`;
  // 1300 predates the process: a reused pid's child, left alone.
  assert.deepEqual(platform.parseChildren(out, started), [1200, 1400]);

  const calls = [];
  const run = (cmd, args, opts, cb) => {
    calls.push([cmd, args]);
    cb(null, out);
  };
  assert.deepEqual(await platform.childrenOf(42, started, { run }), [1200, 1400]);
  assert.equal(calls[0][0], 'powershell.exe');
  assert.match(calls[0][1].at(-1), /ParentProcessId=42'/);
  // Only a plain integer ever reaches the script.
  assert.deepEqual(await platform.childrenOf('42; rm', started, { run }), []);
  assert.deepEqual(platform.childrenOfSync(7, started, { run: () => out }), [1200, 1400]);
  assert.deepEqual(platform.childrenOfSync(7, started, { run: () => { throw new Error('no powershell'); } }), []);
});
