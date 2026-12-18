'use strict';
/**
 * What differs between macOS, Windows and Linux: where app data lives, how a
 * process and everything it started is stopped, and how a terminal is opened.
 * Every function takes the platform as an option so tests can run each path.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');

const PLATFORM = process.platform;

/** The per-user folder apps keep their data in (Claude Desktop's stores live here too). */
function appDataRoot({ platform = PLATFORM, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  if (platform === 'win32') return env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return env.XDG_CONFIG_HOME || path.join(home, '.config');
}

/** This app's data folder when Electron's userData is not available (tests, scripts). */
function fallbackDataDir(options = {}) {
  return path.join(appDataRoot(options), 'Claude Code');
}

/**
 * This app's data folder, the one place every module keeps its files:
 * CCD_DATA_DIR when set (tests, tools), else Electron's userData (which
 * CCD_USER_DATA moves for the smoke test), else this OS's usual place.
 */
function dataDir({ env = process.env } = {}) {
  if (env.CCD_DATA_DIR) return env.CCD_DATA_DIR;
  try {
    // Outside Electron, require('electron') is the path to its binary, with no `app`.
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch {
    /* not under Electron */
  }
  return fallbackDataDir({ env });
}

/** Cache folder for files Claude reads back; kept free of spaces where the OS allows. */
function cacheRoot({ platform = PLATFORM, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ClaudeCodeDesktop');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ClaudeCodeDesktop');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'claude-code-desktop');
}

/** Bytes used by a folder, counted in JS (no `du` on Windows). Symlinks are not followed. */
function dirSizeSync(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* gone meanwhile */
        }
      }
    }
  }
  return total;
}

/** Folder size in bytes, or null. Uses `du` where it exists, it is much faster. */
function dirSize(dir, { platform = PLATFORM } = {}) {
  if (platform === 'win32') return Promise.resolve(fs.existsSync(dir) ? dirSizeSync(dir) : null);
  return new Promise((resolve) => {
    execFile('du', ['-sk', dir], { encoding: 'utf8', timeout: 30_000 }, (err, stdout) =>
      resolve(err ? null : Number(String(stdout).split('\t')[0]) * 1024),
    );
  });
}

/**
 * The command line (macOS, Linux) or image name (Windows) of a running pid,
 * or '' if it cannot be read. Used to tell a recorded process from a reused pid.
 */
function processCommand(pid, { platform = PLATFORM, run = execFileSync } = {}) {
  try {
    if (platform === 'win32') {
      // "claude.exe","1234","Console","1","123,456 K"
      const out = run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      const m = /^"([^"]+)","(\d+)"/m.exec(String(out));
      return m && Number(m[2]) === Number(pid) ? m[1] : '';
    }
    return String(run('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })).trim();
  } catch {
    return '';
  }
}

/** Whether a recorded command is the process now running under its pid. */
function sameProcess(recorded, current, { platform = PLATFORM } = {}) {
  if (!recorded || !current) return false;
  if (platform === 'win32') return path.win32.basename(recorded).toLowerCase() === current.toLowerCase();
  return current.startsWith(recorded);
}

/**
 * Stop a process and its children on Windows, where there are no process
 * groups or signals: taskkill /T walks the tree. Returns true if it ran.
 */
function taskkillTree(pid, { force = false, run = execFileSync } = {}) {
  try {
    run('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/*
 * Children left behind on Windows. When a process exits there, its children
 * keep running and taskkill /T can no longer find them from it. They still
 * carry its pid as ParentProcessId, though, so they can be found by that.
 * Only those created after it started are taken: a pid can be reused.
 */
const CLOCK_SLACK_MS = 2000;

function childrenScript(pid) {
  return `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { '{0},{1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`;
}

/** Pids from the script's "pid,createdMs" lines, created since `sinceMs`. */
function parseChildren(out, sinceMs) {
  const pids = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^(\d+),(\d+)$/.exec(line.trim());
    if (m && Number(m[2]) >= sinceMs - CLOCK_SLACK_MS) pids.push(Number(m[1]));
  }
  return pids;
}

const POWERSHELL_ARGS = (pid) => ['-NoProfile', '-NonInteractive', '-Command', childrenScript(pid)];

/** Children of `pid` started since `sinceMs`, waited for. Used on quit. */
function childrenOfSync(pid, sinceMs, { run = execFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  try {
    return parseChildren(run('powershell.exe', POWERSHELL_ARGS(pid), { encoding: 'utf8', windowsHide: true, timeout: 15_000 }), sinceMs);
  } catch {
    return [];
  }
}

/** Children of `pid` started since `sinceMs`, without blocking. */
function childrenOf(pid, sinceMs, { run = execFile } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    run('powershell.exe', POWERSHELL_ARGS(pid), { encoding: 'utf8', windowsHide: true, timeout: 15_000 }, (err, stdout) =>
      resolve(err ? [] : parseChildren(stdout, sinceMs)),
    );
  });
}

/** Whether file names that differ only in letter case name one file: the default on macOS (APFS) and Windows (NTFS). */
const foldsCase = (platform = PLATFORM) => platform === 'darwin' || platform === 'win32';

/**
 * The real path of `p`, links followed, or of its nearest folder that exists
 * joined with the rest. A path that exists but cannot be resolved stays as given.
 */
function realPath(p, { realpath = fs.realpathSync.native } = {}) {
  let at = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(realpath(at), ...rest);
    } catch {
      if (fs.existsSync(at)) return path.join(at, ...rest);
      const up = path.dirname(at);
      if (up === at) return path.join(at, ...rest);
      rest.unshift(path.basename(at));
      at = up;
    }
  }
}

/** A path as a key two names for one file share: real, and case-folded where the OS ignores case. */
function pathKey(p, { platform = PLATFORM, realpath } = {}) {
  const real = realPath(p, { realpath });
  return foldsCase(platform) ? real.normalize('NFC').toLowerCase() : real;
}

/** Whether two paths name the same file or folder (`~/.Claude` and `~/.claude` on macOS, say). */
function samePath(a, b, options) {
  return pathKey(a, options) === pathKey(b, options);
}

/** Whether `target` is `root` or inside it, by the same rules as samePath. */
function isInside(target, root, options) {
  const t = pathKey(target, options);
  const r = pathKey(root, options);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** Single-quoted for a POSIX shell, so nothing in it is expanded or run. */
const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Open a terminal window running `claude auth login` for a config folder.
 * Returns the command as the user would type it, for display.
 */
function openSignInTerminal({ configDir, isDefault, exe = 'claude', platform = PLATFORM, run = null }) {
  if (platform === 'win32') {
    const env = { ...process.env };
    if (!isDefault) env.CLAUDE_CONFIG_DIR = configDir;
    // `start "" cmd /k <exe> auth login`: a new console that stays open. Node
    // writes the empty title as "". The folder goes in the environment, so
    // nothing in it is parsed by cmd.
    const child = (run || spawn)('cmd.exe', ['/d', '/c', 'start', '', 'cmd.exe', '/k', exe, 'auth', 'login'], {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child?.unref?.();
    const shown = /\s/.test(exe) ? `"${exe}"` : exe;
    return isDefault ? `${shown} auth login` : `set CLAUDE_CONFIG_DIR=${configDir} && ${shown} auth login`;
  }
  const cmd = isDefault ? 'claude auth login' : `CLAUDE_CONFIG_DIR=${shQuote(configDir)} claude auth login`;
  if (platform === 'darwin') {
    const script = `tell application "Terminal" to do script ${JSON.stringify(cmd)}`;
    (run || execFile)('osascript', ['-e', script, '-e', 'tell application "Terminal" to activate'], () => {});
  } else {
    const child = (run || spawn)('x-terminal-emulator', ['-e', 'sh', '-c', `${cmd}; exec sh`], { detached: true, stdio: 'ignore' });
    child?.on?.('error', () => {});
    child?.unref?.();
  }
  return cmd;
}

/**
 * Where Git Bash is, on Windows: Claude Code runs its Bash tool through it and
 * will not start without it. Returns the path, or null when it is missing.
 */
function gitBashPath({ env = process.env, exists = fs.existsSync, run = execFileSync } = {}) {
  if (env.CLAUDE_CODE_GIT_BASH_PATH && exists(env.CLAUDE_CODE_GIT_BASH_PATH)) return env.CLAUDE_CODE_GIT_BASH_PATH;
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean)
    .map((r) => path.win32.join(r, 'Git', 'bin', 'bash.exe'));
  for (const candidate of roots) if (exists(candidate)) return candidate;
  try {
    // git.exe lives in <Git>\cmd or <Git>\mingw64\bin; bash.exe in <Git>\bin.
    const git = String(run('where', ['git'], { encoding: 'utf8', windowsHide: true })).split(/\r?\n/)[0].trim();
    let dir = path.win32.dirname(git);
    for (let i = 0; i < 3 && dir; i++, dir = path.win32.dirname(dir)) {
      const candidate = path.win32.join(dir, 'bin', 'bash.exe');
      if (exists(candidate)) return candidate;
    }
  } catch {
    /* git not on PATH */
  }
  return null;
}

/**
 * Something Claude Code cannot run without on this computer, as
 * { reason, remedy }, or null. On Windows it needs Git Bash for its shell
 * tool; a Git Bash found outside the standard place is put in `env` for it.
 */
function setupProblem({ platform = PLATFORM, env = process.env, findGitBash = gitBashPath } = {}) {
  if (platform !== 'win32') return null;
  const bash = findGitBash({ env });
  if (bash) {
    // Claude Code finds a standard install itself; this covers the rest.
    env.CLAUDE_CODE_GIT_BASH_PATH ||= bash;
    return null;
  }
  return {
    reason: 'Claude Code needs Git for Windows, and it was not found.',
    remedy: 'Install Git for Windows from git-scm.com, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe, then restart the app.',
  };
}

/**
 * The `claude` to run for a sign-in. Windows has no `claude` on PATH unless
 * the CLI was installed separately; the copy bundled with the app, from
 * `bundled()`, does the same sign-in.
 */
function signInExe({ platform = PLATFORM, bundled = () => null } = {}) {
  return platform === 'win32' ? bundled() || 'claude' : 'claude';
}

/** A generic password from the login Keychain by its item (service) name, or ''. macOS only. */
function keychainPassword(service, { platform = PLATFORM, run = execFileSync } = {}) {
  if (!service || platform !== 'darwin') return '';
  try {
    return String(run('security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
  } catch {
    return '';
  }
}

/** A size x size BGRA bitmap holding a filled circle in `rgb`, edges anti-aliased by alpha. */
function circleBitmap(size, [r, g, b]) {
  const buf = Buffer.alloc(size * size * 4);
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      const a = Math.max(0, Math.min(1, c - dist));
      const i = (y * size + x) * 4;
      buf[i] = Math.round(b * a); // premultiplied BGRA
      buf[i + 1] = Math.round(g * a);
      buf[i + 2] = Math.round(r * a);
      buf[i + 3] = Math.round(255 * a);
    }
  }
  return buf;
}

let overlayIcon = null;
let badgeFailed = false;

/** The Windows taskbar overlay dot (the app's accent colour), made once. */
function waitingOverlayIcon(nativeImage) {
  if (!overlayIcon) {
    const accent = [0xc9, 0x64, 0x42];
    overlayIcon = nativeImage.createFromBitmap(circleBitmap(16, accent), { width: 16, height: 16 });
    // High-DPI taskbars use the 32px version.
    overlayIcon.addRepresentation?.({ scaleFactor: 2, width: 32, height: 32, buffer: circleBitmap(32, accent) });
  }
  return overlayIcon;
}

/**
 * Show how many chats are waiting: the Dock badge on macOS, a taskbar overlay
 * dot on Windows (the count is its description), the launcher count on Linux
 * where supported. `count` 0 clears it.
 */
function setWaitingBadge(win, count, { platform = PLATFORM, app, nativeImage } = {}) {
  const n = Math.max(0, Math.floor(Number(count)) || 0);
  try {
    if (platform === 'darwin') {
      app?.dock?.setBadge(n ? String(n) : '');
    } else if (platform === 'win32') {
      if (!win || win.isDestroyed?.()) return;
      if (!nativeImage) nativeImage = require('electron').nativeImage;
      if (n) win.setOverlayIcon(waitingOverlayIcon(nativeImage), `${n} waiting`);
      else win.setOverlayIcon(null, '');
    } else {
      app?.setBadgeCount?.(n);
    }
  } catch (err) {
    // A badge is never worth an error; say so once so a broken one is findable.
    if (!badgeFailed) console.warn('[badge]', err.message);
    badgeFailed = true;
  }
}

module.exports = {
  setWaitingBadge,
  appDataRoot,
  fallbackDataDir,
  dataDir,
  cacheRoot,
  dirSize,
  processCommand,
  sameProcess,
  taskkillTree,
  parseChildren,
  childrenOf,
  childrenOfSync,
  pathKey,
  samePath,
  isInside,
  openSignInTerminal,
  gitBashPath,
  setupProblem,
  signInExe,
  keychainPassword,
};
