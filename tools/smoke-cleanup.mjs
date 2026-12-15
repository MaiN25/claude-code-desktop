/**
 * Scratch folders and cleanup for scripts that drive the real app with real
 * chats (tools/smoke.mjs, and ad-hoc copies of it).
 *
 * The chats use your real ~/.claude, so the CLI files their transcripts under
 * ~/.claude/projects/<encoded working folder>. Each run works in its own
 * temp folder named ccd-smoke-run-XXXXXX, with a marker naming its pid, so
 * that whole history folder belongs to the run and can be deleted, and the
 * folders of earlier runs whose process is gone can be swept at start.
 * Nothing outside folders with that prefix is ever touched.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS = path.join(CLAUDE_DIR, 'projects');
const TMP = fs.realpathSync(os.tmpdir());
export const WORK_PREFIX = 'ccd-smoke-run-';
const OWNER_FILE = '.ccd-smoke-owner';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How the CLI names a working folder's history folder. */
const encodeCwd = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
export const projectDirOf = (work) => path.join(PROJECTS, encodeCwd(work));

/** True while the run that owns this scratch folder is still going. */
function ownerAlive(work) {
  let pid;
  try {
    pid = Number(fs.readFileSync(path.join(work, OWNER_FILE), 'utf8'));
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

/** Session ids with a transcript or extras folder in a run's history folder. */
function sessionIds(work) {
  try {
    return [...new Set(fs.readdirSync(projectDirOf(work)).map((n) => n.replace(/\.jsonl$/, '')).filter((n) => UUID.test(n)))];
  } catch {
    return [];
  }
}

/** Delete a run's history folder, the CLI's per-session extras, and its scratch folder. Returns the sessions removed. */
function removeRun(work) {
  const ids = sessionIds(work);
  fs.rmSync(projectDirOf(work), { recursive: true, force: true });
  for (const id of ids) {
    for (const side of ['session-env', 'file-history']) fs.rmSync(path.join(CLAUDE_DIR, side, id), { recursive: true, force: true });
  }
  fs.rmSync(work, { recursive: true, force: true });
  return ids.length;
}

/** Scratch folders of earlier runs, found by their history folder, whose process is gone. */
function staleRuns() {
  const head = encodeCwd(path.join(TMP, WORK_PREFIX));
  let names = [];
  try {
    names = fs.readdirSync(PROJECTS);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(head) && /^[A-Za-z0-9]{6}$/.test(n.slice(head.length)))
    .map((n) => path.join(TMP, WORK_PREFIX + n.slice(head.length)))
    .filter((work) => !ownerAlive(work));
}

/** Sweep earlier runs, then make this run's data and working folders. */
export function makeScratch() {
  const swept = staleRuns().reduce((n, work) => n + removeRun(work), 0);
  const dataDir = fs.mkdtempSync(path.join(TMP, 'ccd-smoke-data-'));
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
  const found = sessionIds(workDir);
  const untracked = found.filter((id) => !ours.has(id)).length;
  const removed = removeRun(workDir);
  // A CLI that was still exiting may write once more: look again.
  await sleep(2000);
  const late = fs.existsSync(projectDirOf(workDir)) ? removeRun(workDir) : 0;
  fs.rmSync(dataDir, { recursive: true, force: true });
  return { deleted: created.size, removed, untracked, late, left: fs.existsSync(projectDirOf(workDir)) };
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
