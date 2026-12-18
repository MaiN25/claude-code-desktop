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

test('only Windows can be missing something to run Claude Code', () => {
  assert.equal(platform.setupProblem({ platform: 'darwin', findGitBash: () => null }), null);
  assert.equal(platform.setupProblem({ platform: 'linux', findGitBash: () => null }), null);
  const env = {};
  assert.equal(platform.setupProblem({ platform: 'win32', env, findGitBash: () => 'D:\\Git\\bin\\bash.exe' }), null);
  assert.equal(env.CLAUDE_CODE_GIT_BASH_PATH, 'D:\\Git\\bin\\bash.exe', 'a Git Bash found is handed to Claude Code');
  const set = { CLAUDE_CODE_GIT_BASH_PATH: 'E:\\bash.exe' };
  platform.setupProblem({ platform: 'win32', env: set, findGitBash: () => 'D:\\Git\\bin\\bash.exe' });
  assert.equal(set.CLAUDE_CODE_GIT_BASH_PATH, 'E:\\bash.exe', 'a path already set is kept');
  const problem = platform.setupProblem({ platform: 'win32', env: {}, findGitBash: () => null });
  assert.match(problem.reason, /Git for Windows/);
  assert.ok(problem.remedy);
});

test('sign-in runs the bundled claude only on Windows', () => {
  let asked = 0;
  const bundled = () => (asked++, 'C:\\app\\claude.exe');
  assert.equal(platform.signInExe({ platform: 'darwin', bundled }), 'claude');
  assert.equal(platform.signInExe({ platform: 'linux', bundled }), 'claude');
  assert.equal(asked, 0, 'the bundled binary is not looked for off Windows');
  assert.equal(platform.signInExe({ platform: 'win32', bundled }), 'C:\\app\\claude.exe');
  assert.equal(platform.signInExe({ platform: 'win32', bundled: () => null }), 'claude');
});

test('Keychain items are read on macOS only', () => {
  const calls = [];
  const run = (cmd, args) => (calls.push([cmd, ...args]), 'secret\n');
  assert.equal(platform.keychainPassword('item', { platform: 'darwin', run }), 'secret');
  assert.deepEqual(calls, [['security', 'find-generic-password', '-s', 'item', '-w']]);
  assert.equal(platform.keychainPassword('item', { platform: 'win32', run }), '');
  assert.equal(platform.keychainPassword('item', { platform: 'linux', run }), '');
  assert.equal(platform.keychainPassword('', { platform: 'darwin', run }), '');
  assert.equal(calls.length, 1);
  assert.equal(platform.keychainPassword('gone', { platform: 'darwin', run: () => { throw new Error('not found'); } }), '');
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

test('samePath: one folder by a link, by case on macOS and Windows, and before it exists', () => {
  const { samePath, isInside } = platform;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-samepath-'));
  made.push(root);
  const dir = path.join(root, '.claude');
  fs.mkdirSync(dir);
  fs.symlinkSync(dir, path.join(root, 'link'));
  // A realpath that keeps the case it was given, as on a case-insensitive disk.
  const keepCase = (p) => fs.realpathSync(p);
  const upper = path.join(root, '.Claude');
  if (fs.existsSync(upper)) {
    assert.equal(samePath(upper, dir, { platform: 'darwin', realpath: keepCase }), true);
    assert.equal(samePath(upper, dir, { platform: 'win32', realpath: keepCase }), true);
    assert.equal(samePath(upper, dir), true, 'this disk ignores case');
  }
  assert.equal(samePath(upper, dir, { platform: 'linux', realpath: keepCase }), false, 'Linux keeps case');
  assert.equal(samePath(path.join(root, 'link'), dir), true);
  assert.equal(samePath(path.join(root, 'link', 'new', '..', 'x'), path.join(dir, 'x')), true, 'a path not made yet');
  assert.equal(samePath(path.join(root, 'other'), dir), false);
  assert.equal(isInside(path.join(root, 'link', 'skills'), dir), true);
  assert.equal(isInside(path.join(root, '.claude-gw'), dir), false, 'a sibling with the same prefix is not inside');
});

test('the waiting badge follows each platform', () => {
  const nativeImage = { createFromBitmap: (buf, o) => ({ buf, ...o, reps: [], addRepresentation(r) { this.reps.push(r); } }) };
  const calls = [];
  const win = { isDestroyed: () => false, setOverlayIcon: (...a) => calls.push(a) };
  platform.setWaitingBadge(win, 3, { platform: 'win32', nativeImage });
  platform.setWaitingBadge(win, 0, { platform: 'win32', nativeImage });
  platform.setWaitingBadge(win, 2, { platform: 'win32', nativeImage });
  assert.equal(calls[0][1], '3 waiting');
  assert.equal(calls[0][0].width, 16);
  assert.equal(calls[0][0].buf.length, 16 * 16 * 4);
  const { buf } = calls[0][0];
  const px = (x, y) => [...buf.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
  assert.deepEqual(px(8, 8), [0x42, 0x64, 0xc9, 0xff], 'centre is the accent, BGRA');
  assert.deepEqual(px(0, 0), [0, 0, 0, 0], 'corner is clear');
  assert.equal(calls[0][0].reps[0].scaleFactor, 2);
  assert.equal(calls[0][0].reps[0].buffer.length, 32 * 32 * 4);
  assert.deepEqual(calls[1], [null, '']);
  assert.equal(calls[2][0], calls[0][0], 'the icon is made once');

  const dead = { isDestroyed: () => true, setOverlayIcon: () => assert.fail('destroyed window') };
  platform.setWaitingBadge(dead, 1, { platform: 'win32', nativeImage });
  platform.setWaitingBadge(null, 1, { platform: 'win32', nativeImage });

  const badges = [];
  const app = { dock: { setBadge: (t) => badges.push(t) }, setBadgeCount: (n) => badges.push(n) };
  platform.setWaitingBadge(win, 4, { platform: 'darwin', app });
  platform.setWaitingBadge(win, 0, { platform: 'darwin', app });
  platform.setWaitingBadge(win, 5, { platform: 'linux', app });
  platform.setWaitingBadge(win, 1, { platform: 'linux', app: {} });
  assert.deepEqual(badges, ['4', '', 5]);
});

test('tildeOf shortens only the home folder and its children', () => {
  assert.equal(Paths.tildeOf('/Users/mai', '/Users/mai'), '~');
  assert.equal(Paths.tildeOf('/Users/mai/code', '/Users/mai'), '~/code');
  assert.equal(Paths.tildeOf('/Users/mailer', '/Users/mai'), '/Users/mailer');
  assert.equal(Paths.tildeOf('/Users/mailer/x', '/Users/mai'), '/Users/mailer/x');
  assert.equal(Paths.tildeOf('/users/mai/code', '/Users/mai'), '/users/mai/code', 'POSIX stays case-sensitive');
  assert.equal(Paths.tildeOf('c:\\users\\x\\code', 'C:\\Users\\x'), '~\\code');
  assert.equal(Paths.tildeOf('c:\\users\\x', 'C:\\Users\\x'), '~');
  assert.equal(Paths.tildeOf('C:\\Users\\xavier', 'C:\\Users\\x'), 'C:\\Users\\xavier');
  assert.equal(Paths.tildeOf('C:/Users/x/code', 'C:\\Users\\x'), '~/code');
  assert.equal(Paths.tildeOf('\\\\Srv\\Home\\x\\a', '//srv/home/x'), '~\\a');
});

test('folderKey unifies Windows spellings and leaves POSIX alone', () => {
  assert.equal(Paths.folderKey('c:\\proj'), 'c:\\proj');
  assert.equal(Paths.folderKey('C:\\Proj'), 'c:\\proj');
  assert.equal(Paths.folderKey('C:/proj'), 'c:\\proj');
  assert.equal(Paths.folderKey('C:\\proj\\'), 'c:\\proj');
  assert.equal(Paths.folderKey('C:\\'), 'c:\\');
  assert.equal(Paths.folderKey('c:'), 'c:\\');
  assert.equal(Paths.folderKey('/Users/Mai/proj/'), '/Users/Mai/proj');
  assert.equal(Paths.folderKey('/Users/Mai/proj'), '/Users/Mai/proj');
  assert.equal(Paths.folderKey('/'), '/');
  assert.equal(Paths.folderKey(''), '');
});

test('folderKey treats UNC paths like drive paths, with \\\\server\\share as the root', () => {
  assert.equal(Paths.folderKey('\\\\Srv\\Share\\Proj\\'), '\\\\srv\\share\\proj');
  assert.equal(Paths.folderKey('//srv/share/proj'), '\\\\srv\\share\\proj');
  assert.equal(Paths.folderKey('\\\\srv\\share\\'), '\\\\srv\\share');
  assert.equal(Paths.folderKey('\\\\srv\\share'), '\\\\srv\\share');
});
