'use strict';
/**
 * Every Claude Code process this app starts, and how it is stopped.
 *
 * A CLI process starts its own children: MCP servers, Bash commands, hooks.
 * Closing its stdin (what the SDK does) ends the CLI, but a child that ignores
 * the hang-up lives on, and if the app is force-quit or crashes, the CLI
 * itself does. So each CLI is started as the leader of its own process group,
 * stopped by signalling the whole group (SIGTERM, then SIGKILL after a grace
 * period), and recorded in a file so a later launch can clean up what a crash
 * left behind.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const platform = require('./platform');

const WINDOWS = process.platform === 'win32';

/** pid -> { command, startedAt } */
const live = new Map();

function dataDir() {
  if (process.env.CCD_DATA_DIR) return process.env.CCD_DATA_DIR;
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch {
    /* not under Electron */
  }
  return platform.fallbackDataDir();
}

const REGISTRY = () => path.join(dataDir(), 'children.json');

/** Write the registry atomically: a torn file would lose track of processes. */
function persist() {
  try {
    const file = REGISTRY();
    const tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify([...live.entries()].map(([pid, info]) => ({ pid, ...info }))));
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error('[procs] registry write failed:', err.message);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Signal a whole process group, falling back to the single process. Windows
 * has neither groups nor signals: taskkill /T /F stops the tree. Forced even
 * for SIGTERM, as Node's own kill() is there; a console program ignores the
 * polite form.
 */
function signalGroup(pid, signal) {
  if (WINDOWS) return signal === 0 ? alive(pid) : platform.taskkillTree(pid, { force: true });
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

const forget = (pid) => {
  live.delete(pid);
  persist();
};

/**
 * Windows: stop what a process that has already exited left running. Its
 * children are found by their recorded parent (see platform.childrenOf).
 * Resolves with how many were stopped.
 */
async function stopLeftovers(pid, startedAt) {
  const children = await platform.childrenOf(pid, startedAt);
  for (const child of children) platform.taskkillTree(child, { force: true });
  return children.length;
}

/**
 * Stop a process and everything it started: SIGTERM to the group now, SIGKILL
 * to whatever is left after `graceMs`. Resolves once it is gone (or killed).
 */
function killTree(pid, graceMs = 2500) {
  if (!pid) return Promise.resolve();
  // Windows has only the forced stop, so give the process the grace period to
  // end on its own (its stdin is closed) before using it.
  if (!WINDOWS) signalGroup(pid, 'SIGTERM');
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (!alive(pid)) {
        clearInterval(tick);
        // On Windows it ended on its own, so its children may still run: the
        // exit handler stops them and then forgets it. Until then it stays
        // recorded, so a quit or the next launch can still find them.
        if (!WINDOWS) forget(pid);
        resolve();
      } else if (Date.now() - started > graceMs) {
        clearInterval(tick);
        signalGroup(pid, 'SIGKILL');
        live.delete(pid);
        persist();
        resolve();
      }
    }, 100);
  });
}

/**
 * A `spawnClaudeCodeProcess` for the SDK: the same process it would start,
 * but in its own group, tracked, with `kill` reaching the whole group and
 * stderr forwarded (the SDK does not read it from a custom spawn).
 */
function spawnTracked(options, { onStderr = null, onSpawn = null } = {}) {
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Its own process group, so the group can be signalled. On Windows that
    // would open a console window instead; taskkill /T finds the tree there.
    detached: !WINDOWS,
    windowsHide: true,
  });
  const startedAt = Date.now();
  if (child.pid) {
    live.set(child.pid, { command: options.command, startedAt });
    persist();
    onSpawn?.(child.pid);
  }
  child.stderr?.on('data', (chunk) => onStderr?.(String(chunk)));
  const leaderKill = child.kill.bind(child);
  child.kill = (signal = 'SIGTERM') => (child.pid ? signalGroup(child.pid, signal) : leaderKill(signal));
  // The SDK aborts this signal after its own grace window; take the group with it.
  options.signal?.addEventListener('abort', () => child.pid && killTree(child.pid, 1500));
  child.on('exit', () => {
    // The leader is gone; give its children a moment, then make sure.
    if (child.pid) {
      const pid = child.pid;
      if (WINDOWS) {
        setTimeout(() => {
          stopLeftovers(pid, startedAt)
            .then((n) => n && console.log(`[procs] stopped ${n} process(es) left by ${pid}`))
            .finally(() => forget(pid));
        }, 1000);
        return;
      }
      setTimeout(() => {
        signalGroup(pid, 'SIGTERM');
        live.delete(pid);
        persist();
      }, 1000);
    }
  });
  return child;
}

/** Stop every tracked process. Used on quit. */
function killAll(graceMs = 1500) {
  return Promise.all([...live.keys()].map((pid) => killTree(pid, graceMs)));
}

/** Synchronous last resort for quit: SIGKILL every group still alive. */
function killAllNow() {
  for (const [pid, { startedAt }] of live) {
    if (alive(pid)) signalGroup(pid, 'SIGKILL');
    // A Windows leader that already ended: its children, found by their parent.
    else if (WINDOWS) for (const c of platform.childrenOfSync(pid, startedAt)) platform.taskkillTree(c, { force: true });
  }
  live.clear();
  persist();
}

/**
 * Clean up after a crash or force-quit: any recorded process still alive,
 * whose command line is still the one recorded (a reused pid is left alone),
 * is stopped with its group. Returns how many were stopped.
 */
function sweepOrphans() {
  let records = [];
  try {
    records = JSON.parse(fs.readFileSync(REGISTRY(), 'utf8'));
  } catch {
    return 0;
  }
  let stopped = 0;
  for (const { pid, command, startedAt } of Array.isArray(records) ? records : []) {
    if (!pid) continue;
    if (!alive(pid)) {
      // Elsewhere a dead leader's group went with it or was reparented and is
      // out of reach; on Windows its children can still be found by parent.
      if (WINDOWS && startedAt) {
        stopLeftovers(pid, startedAt).then((n) => n && console.log(`[procs] stopped ${n} process(es) left by ${pid} last run`));
      }
      continue;
    }
    if (!platform.sameProcess(command, platform.processCommand(pid))) continue;
    signalGroup(pid, 'SIGTERM');
    setTimeout(() => alive(pid) && signalGroup(pid, 'SIGKILL'), 2000);
    stopped += 1;
  }
  live.clear();
  persist();
  return stopped;
}

const trackedCount = () => live.size;

module.exports = { dataDir, spawnTracked, killTree, killAll, killAllNow, sweepOrphans, trackedCount, signalGroup };
