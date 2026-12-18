/**
 * Scratch folders and cleanup for scripts that drive the real app with real
 * chats (tools/smoke.mjs, and ad-hoc copies of it).
 *
 * The chats use your real ~/.claude, so the CLI files their transcripts under
 * ~/.claude/projects/<encoded working folder>. Each run works in its own
 * temp folder named ccd-smoke-run-XXXXXX, with a marker naming its pid, so
 * that whole history folder belongs to the run and can be deleted, and the
 * folders of earlier runs whose process is gone can be swept at start.
 * Providers with their own config folder (~/.claude-databricks, ...) get the
 * same: the CLI leaves a projects/<encoded folder> there too, so the run's
 * folder is removed from every config folder its providers.json names, and
 * the start-of-run sweep looks in every ~/.claude* folder. The throwaway
 * data folder (ccd-smoke-data-*) carries an owner marker too; stale ones in
 * the temp folder are swept (a folder without a marker only after a day).
 * Nothing outside folders with those prefixes is ever touched.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const TMP = fs.realpathSync(os.tmpdir());
export const WORK_PREFIX = 'ccd-smoke-run-';
export const DATA_PREFIX = 'ccd-smoke-data-';
const OLD_DATA_MS = 24 * 3600 * 1000;
const OWNER_FILE = '.ccd-smoke-owner';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How the CLI names a working folder's history folder. */
const encodeCwd = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
export const projectDirOf = (work, configDir = CLAUDE_DIR) => path.join(configDir, 'projects', encodeCwd(work));

/** Config folders the CLI may have written to: ~/.claude and its ~/.claude-* siblings. */
function homeConfigDirs() {
  const home = os.homedir();
  try {
    return fs
      .readdirSync(home)
      .filter((n) => n === '.claude' || n.startsWith('.claude-'))
      .map((n) => path.join(home, n))
      .filter((d) => fs.existsSync(path.join(d, 'projects')));
  } catch {
    return [CLAUDE_DIR];
  }
}

/** ~/.claude plus the config folders named by a run's throwaway providers.json. */
export function runConfigDirs(dataDir) {
  const dirs = new Set([CLAUDE_DIR]);
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf8'));
    for (const p of Array.isArray(list) ? list : []) if (typeof p?.configDir === 'string' && path.isAbsolute(p.configDir)) dirs.add(p.configDir);
  } catch {
    /* no providers file: the default folder only */
  }
  return [...dirs];
}

/** True while the process whose pid is in `file` is still going. */
function pidAlive(file) {
  let pid;
  try {
    pid = Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** True while the run that owns this scratch folder is still going. */
const ownerAlive = (work) => pidAlive(path.join(work, OWNER_FILE));

/** Session ids with a transcript or extras folder in a run's history folder. */
function sessionIds(work, configDirs = [CLAUDE_DIR]) {
  try {
    return [...new Set(configDirs.flatMap((c) => fs.readdirSync(projectDirOf(work, c))).map((n) => n.replace(/\.jsonl$/, '')).filter((n) => UUID.test(n)))];
  } catch {
    return [];
  }
}

/** Delete a run's history folder, the CLI's per-session extras, and its scratch folder. Returns the sessions removed. */
export function removeRun(work, configDirs = [CLAUDE_DIR]) {
  const ids = sessionIds(work, configDirs);
  for (const c of configDirs) {
    fs.rmSync(projectDirOf(work, c), { recursive: true, force: true });
    for (const id of ids) {
      for (const side of ['session-env', 'file-history']) fs.rmSync(path.join(c, side, id), { recursive: true, force: true });
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  return ids.length;
}

/** Scratch folders of earlier runs, found by their history folder, whose process is gone. */
export function staleRuns(configDirs = homeConfigDirs(), tmp = TMP) {
  const head = encodeCwd(path.join(tmp, WORK_PREFIX));
  const found = new Set();
  for (const c of configDirs) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(c, 'projects'));
    } catch {
      continue;
    }
    for (const n of names) if (n.startsWith(head) && /^[A-Za-z0-9]{6}$/.test(n.slice(head.length))) found.add(path.join(tmp, WORK_PREFIX + n.slice(head.length)));
  }
  return [...found].filter((work) => !ownerAlive(work));
}

/**
 * Remove ccd-smoke-data-* folders of dead runs from `tmp`: a folder whose
 * marker names a dead pid, or one with no marker that is over a day old.
 * Returns how many were removed.
 */
export function sweepDataDirs(tmp = TMP, now = Date.now()) {
  let names = [];
  try {
    names = fs.readdirSync(tmp);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names.filter((x) => x.startsWith(DATA_PREFIX))) {
    const dir = path.join(tmp, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) continue;
      const marker = path.join(dir, OWNER_FILE);
      const stale = fs.existsSync(marker) ? !pidAlive(marker) : now - st.mtimeMs > OLD_DATA_MS;
      if (!stale) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      n++;
    } catch {
      /* leave it */
    }
  }
  return n;
}

/** Sweep earlier runs, then make this run's data and working folders. */
export function makeScratch() {
  const configDirs = homeConfigDirs();
  const swept = staleRuns(configDirs).reduce((n, work) => n + removeRun(work, configDirs), 0);
  sweepDataDirs();
  const dataDir = fs.mkdtempSync(path.join(TMP, DATA_PREFIX));
  fs.writeFileSync(path.join(dataDir, OWNER_FILE), String(process.pid));
  const workDir = fs.mkdtempSync(path.join(TMP, WORK_PREFIX));
  fs.writeFileSync(path.join(workDir, OWNER_FILE), String(process.pid));
  return { dataDir, workDir, swept };
}

/** The app's list of Claude Code processes it started. */
function listedProcs(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'children.json'), 'utf8'));
  } catch {
    return [];
  }
}

/** Stop listed processes still running once the app is gone, unless the pid now belongs to something else. */
function killListed(procs) {
  for (const { pid, command } of procs) {
    let cmd;
    try {
      cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    } catch {
      continue; // gone (or no ps)
    }
    if (command && !cmd.includes(path.basename(String(command)))) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
}

/** Close every chat in the renderer, kept idle ones included; returns their session keys. */
const CLOSE_ALL = `const keys = [];
  const add = (s) => s && s.activeSessionId && keys.push((s.activeProfileId || s.profileId) + ':' + s.activeSessionId);
  add(state);
  for (const v of [...state.views.values()]) {
    add(v.saved); clearTimeout(v.expiry); state.views.delete(v.saved.conversationId);
    await bridge.disposeConversation({ conversationId: v.saved.conversationId });
  }
  if (state.conversationId) await bridge.disposeConversation({ conversationId: state.conversationId });
  return keys;`;

/**
 * End a run: close every chat's process first (a CLI still running can write
 * its transcript again after it is deleted), delete the sessions through the
 * app, quit it, stop any CLI it left, then delete the run's whole history
 * folder and both scratch folders. Never throws for the app's part.
 *
 * @param {object} run
 * @param {import('node:child_process').ChildProcess} run.app
 * @param {(expr: string, opts?: object) => Promise<any>} run.ev  evaluate in the renderer
 * @param {() => boolean} run.connected  whether `ev` can reach the renderer
 * @param {Set<string>} run.created  "profileId:sessionId" keys the script made
 * @returns {Promise<{ deleted: number, removed: number, untracked: number, late: number, left: boolean }>}
 */
export async function finishRun({ app, ev, connected, created, dataDir, workDir }) {
  const count = () => listedProcs(dataDir).length;
  if (connected()) {
    const keys = await ev(CLOSE_ALL, { timeout: 15_000 }).catch(() => []);
    for (const k of keys || []) created.add(k);
    for (const end = Date.now() + 10_000; count() && Date.now() < end; ) await sleep(250);
    for (const key of created) {
      const [profileId, sessionId] = key.split(':');
      await ev(`return (await bridge.deleteSession({ profileId: ${JSON.stringify(profileId)}, sessionId: ${JSON.stringify(sessionId)} })).ok`, { timeout: 15_000 }).catch(() => {});
    }
  }
  const listed = listedProcs(dataDir);
  const running = () => app.exitCode === null && app.signalCode === null;
  if (running()) app.kill('SIGTERM');
  for (const end = Date.now() + 6000; running() && Date.now() < end; ) await sleep(100);
  if (running()) app.kill('SIGKILL');
  killListed([...listed, ...listedProcs(dataDir)]);
  await sleep(500);
  const ours = new Set([...created].map((k) => k.split(':')[1]));
  const configDirs = runConfigDirs(dataDir); // read before the data folder goes
  const found = sessionIds(workDir, configDirs);
  const untracked = found.filter((id) => !ours.has(id)).length;
  const removed = removeRun(workDir, configDirs);
  // A CLI that was still exiting may write once more: look again.
  await sleep(2000);
  const remains = () => configDirs.some((c) => fs.existsSync(projectDirOf(workDir, c)));
  const late = remains() ? removeRun(workDir, configDirs) : 0;
  fs.rmSync(dataDir, { recursive: true, force: true });
  return { deleted: created.size, removed, untracked, late, left: remains() };
}

/** Run `finish` (once) on Ctrl-C or a kill, then exit. */
export function finishOnSignal(finish) {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => {
      console.log(`\n${sig}: closing the app and deleting this run's chats…`);
      Promise.resolve()
        .then(finish)
        .catch(() => {})
        .finally(() => process.exit(130));
    });
  }
}
