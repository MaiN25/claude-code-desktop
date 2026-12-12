#!/usr/bin/env node
/**
 * Live smoke test: launches the app, runs a few tiny real chats on Haiku at
 * low effort (well under a cent per run), and checks the features that unit
 * tests cannot reach. It drives the renderer through the DevTools protocol.
 *
 *   npm run smoke
 *
 * Isolation: the app runs with its own throwaway data folder (CCD_USER_DATA),
 * so your prefs, providers, drafts and process list are untouched. Chats run
 * in a temporary folder and every session the test creates is deleted at the
 * end. It uses your claude.ai login (the default provider).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = path.join(root, 'node_modules', '.bin', 'electron');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-smoke-data-'));
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-smoke-work-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const pass = (name, detail = '') => results.push({ ok: true, name, detail });
const failed = (name, detail = '') => results.push({ ok: false, name, detail });

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const port = await freePort();
const app = spawn(electron, [root, `--remote-debugging-port=${port}`], {
  env: { ...process.env, CCD_USER_DATA: dataDir },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let appLog = '';
app.stderr.on('data', (c) => (appLog += c));

let ws;
let id = 0;
const errors = [];

async function connect() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = pages.find((p) => p.type === 'page' && p.url.includes('index.html'));
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => {
          ws.addEventListener('open', r);
          ws.addEventListener('error', j);
        });
        ws.addEventListener('message', (m) => {
          const d = JSON.parse(m.data);
          if (d.method === 'Runtime.exceptionThrown') {
            errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
          }
        });
        send('Runtime.enable');
        return;
      }
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error('The app window did not come up.');
}

function send(method, params = {}) {
  const my = ++id;
  return new Promise((resolve) => {
    const h = (m) => {
      const d = JSON.parse(m.data);
      if (d.id !== my) return;
      ws.removeEventListener('message', h);
      resolve(d.result);
    };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id: my, method, params }));
  });
}

/** Evaluate in the renderer; returns the value or throws the page's error. */
async function ev(expression, { timeout = 120_000 } = {}) {
  const r = await Promise.race([
    send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true }),
    sleep(timeout).then(() => ({ exceptionDetails: { text: `timed out after ${timeout / 1000}s` } })),
  ]);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

/** Wait in the renderer until `cond` is truthy. */
const until = (cond, { timeout = 90_000, every = 250 } = {}) =>
  ev(`const end = Date.now() + ${timeout}; while (Date.now() < end) { const v = (${cond}); if (v) return v; await new Promise(r => setTimeout(r, ${every})); } throw new Error('waited too long for: ' + ${JSON.stringify(cond)});`, { timeout: timeout + 5000 });

async function step(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (err) {
    failed(name, String(err.message || err).split('\n')[0].slice(0, 200));
  }
}

const created = new Set();
const remember = () => ev(`return state.activeSessionId ? (state.activeProfileId || state.profileId) + ':' + state.activeSessionId : null;`).then((k) => k && created.add(k));

try {
  await connect();
  await until('document.readyState === "complete" && window.api && state.profiles.length');

  await step('App loads with no script errors', async () => {
    await sleep(1500);
    if (errors.length) throw new Error(errors[0]);
    return `${await ev('return state.profiles.map(p => p.id + (p.ok ? "" : "(not ready)")).join(", ")')}`;
  });

  await step('No pop-up at launch', async () => {
    await sleep(1500);
    if (!(await ev('return dom.dialog.hidden'))) throw new Error('a dialog is open');
  });

  // Haiku at low effort, in a scratch folder, asking each time.
  await ev(`dom.dialog.hidden = true; state.chosenModel = state.defaultModel = 'haiku'; state.effort = state.defaultEffort = 'low'; state.permissionMode = 'default'; await setCwd(${JSON.stringify(workDir)}); await newChat({ keepFolder: true }); return true;`);

  await step('A reply streams and finishes', async () => {
    await ev(`dom.input.value = 'Reply with exactly the word SMOKE-OK and nothing else.'; await send(); return true;`);
    await until('state.busy === false && [...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("SMOKE-OK"))');
    await remember();
    const foot = await ev('return document.querySelector("#messages .turn-foot")?.textContent || ""');
    if (!foot.includes('$')) throw new Error('no cost footer');
    return foot.trim();
  });

  await step('A file edit asks for permission, shows a diff, folds the turn', async () => {
    await ev(`dom.input.value = 'Use the Write tool to create hello.txt in the current folder containing exactly: hi. Then reply DONE.'; await send(); return true;`);
    await until('document.querySelector(".permission:not(.resolved) .btn-accent")');
    const diffLines = await ev('return document.querySelectorAll(".permission:not(.resolved) .diff-line").length');
    await ev('document.querySelector(".permission:not(.resolved) .btn-accent").click(); return true;');
    await until('state.busy === false');
    if (!fs.existsSync(path.join(workDir, 'hello.txt'))) throw new Error('hello.txt was not written');
    const folded = await ev('return document.querySelectorAll("#messages .work").length');
    if (!diffLines) throw new Error('permission card showed no diff');
    if (!folded) throw new Error('the turn was not folded into a "Worked" row');
    return `${diffLines} diff line(s), ${folded} folded turn(s)`;
  });

  await step('Fork from a reply opens a shorter branch under the original', async () => {
    const parent = await ev('return (state.activeProfileId || state.profileId) + ":" + state.activeSessionId');
    const before = await ev('return document.querySelectorAll("#messages .bubble-assistant").length');
    await ev(`const t = [...document.querySelectorAll('#messages > .turn')].find(t => t.querySelector(':scope > .bubble-assistant')); t.querySelector('.msg-action').click(); return true;`);
    await until(`state.activeSessionId && (state.activeProfileId || state.profileId) + ':' + state.activeSessionId !== ${JSON.stringify(parent)} && !state.busy`, { timeout: 30_000 });
    await sleep(1500);
    await remember();
    const after = await ev('return document.querySelectorAll("#messages .bubble-assistant").length');
    const nested = await ev(`return state.parentByChild.get((state.activeProfileId || state.profileId) + ':' + state.activeSessionId) === ${JSON.stringify(parent)}`);
    if (after >= before) throw new Error(`fork has ${after} replies, original ${before}`);
    if (!nested) throw new Error('fork is not nested under its original');
    return `${before} → ${after} replies`;
  });

  await step('A chat keeps running in the background and comes back', async () => {
    await ev(`await newChat({ keepFolder: true }); dom.input.value = 'Write the numbers 1 to 40, one per line, then the word END.'; await send(); return true;`);
    await until('state.busy === true', { timeout: 20_000 });
    await ev('await newChat({ keepFolder: true }); return true;');
    if ((await ev('return state.views.size')) !== 1) throw new Error('the running chat was not parked');
    await until('[...state.views.values()][0]?.status === "done"');
    await ev('const v = [...state.views.values()][0]; v.saved.activeSessionId && null; await resumeParked(v); return true;');
    await remember();
    await until('[...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("END"))', { timeout: 10_000 });
    return 'parked, finished, restored';
  });

  await step('Closing every chat stops every Claude Code process', async () => {
    await ev('await newChat({ keepFolder: true }); for (const v of [...state.views.values()]) await closeParked(v); return true;');
    const file = path.join(dataDir, 'children.json');
    const end = Date.now() + 8000;
    let left = -1;
    while (Date.now() < end) {
      left = JSON.parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]').length;
      if (left === 0) break;
      await sleep(250);
    }
    if (left !== 0) throw new Error(`${left} process group(s) still tracked`);
    return 'none left';
  });

  await step('No script errors during the run', async () => {
    if (errors.length) throw new Error(errors[0]);
  });
} catch (err) {
  failed('Smoke test could not run', String(err.message || err).split('\n')[0]);
} finally {
  // Delete what the test created, then the scratch folders.
  try {
    if (ws) {
      for (const key of created) {
        const [profileId, sessionId] = key.split(':');
        await ev(`return (await bridge.deleteSession({ profileId: ${JSON.stringify(profileId)}, sessionId: ${JSON.stringify(sessionId)} })).ok`, { timeout: 15_000 }).catch(() => {});
      }
    }
  } catch {
    /* best effort */
  }
  app.kill('SIGTERM');
  await sleep(1500);
  if (app.exitCode === null) app.kill('SIGKILL');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  // The CLI keeps one history folder per working directory; drop the scratch one.
  const projDir = path.join(os.homedir(), '.claude', 'projects', workDir.replace(/[^a-zA-Z0-9]/g, '-'));
  if (fs.existsSync(projDir) && fs.readdirSync(projDir).every((n) => !n.endsWith('.jsonl'))) fs.rmSync(projDir, { recursive: true, force: true });

  const bad = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✔' : '✖'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  console.log(bad.length ? `\n${bad.length} of ${results.length} checks failed.` : `\nAll ${results.length} checks passed.`);
  if (bad.length && process.env.SMOKE_VERBOSE) console.log(appLog.slice(-2000));
  process.exit(bad.length ? 1 : 0);
}
