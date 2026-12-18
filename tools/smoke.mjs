#!/usr/bin/env node
/**
 * Live smoke test: launches the app, runs a few tiny real chats on Haiku at
 * low effort (well under a cent per run), and checks the features that unit
 * tests cannot reach. It drives the renderer through the DevTools protocol.
 *
 *   npm run smoke
 *
 * Isolation: the app runs with its own throwaway data folder (CCD_USER_DATA,
 * CCD_DATA_DIR), so your prefs, providers, drafts, process list and tool
 * cache are untouched. Chats run in a temporary ccd-smoke-run-* folder; at
 * the end, also after a failure or Ctrl-C, every chat is closed and the CLI's
 * history folder for it is deleted (see smoke-cleanup.mjs). It uses your
 * claude.ai login (the default provider).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { makeScratch, finishRun, finishOnSignal } from './smoke-cleanup.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = path.join(root, 'node_modules', '.bin', 'electron');
const { dataDir, workDir, swept } = makeScratch();
if (swept) console.log(`Removed ${swept} chat(s) left by earlier smoke runs.`);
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

let port;
let app;
let appLog = '';
/** Start the app on a free debugging port, with the run's own data folder. */
async function launch() {
  port = await freePort();
  app = spawn(electron, [root, `--remote-debugging-port=${port}`], {
    env: { ...process.env, CCD_USER_DATA: dataDir, CCD_DATA_DIR: dataDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  app.stderr.on('data', (c) => (appLog += c));
}
await launch();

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
const until = (cond, { timeout = 90_000 } = {}) =>
  ev(`const end = Date.now() + ${timeout}; while (Date.now() < end) { const v = (${cond}); if (v) return v; await new Promise(r => setTimeout(r, 250)); } throw new Error('waited too long for: ' + ${JSON.stringify(cond)});`, { timeout: timeout + 5000 });

async function step(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (err) {
    failed(name, String(err.message || err).split('\n')[0].slice(0, 200));
  }
}

const created = new Set();
// Chats left idle stay reachable (the "Keep idle chats reachable" setting), each
// with its CLI. Steps that count processes or parked chats close them first.
const DROP_KEPT = 'for (const v of [...state.views.values()]) if (v.status === "idle") dropIdleView(v);';
const tracked = () => {
  const file = path.join(dataDir, 'children.json');
  return JSON.parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]').length;
};
const remember = () => ev(`return state.activeSessionId ? (state.activeProfileId || state.profileId) + ':' + state.activeSessionId : null;`).then((k) => k && created.add(k));
let finishing = null;
const finish = () => (finishing ||= finishRun({ app, ev, connected: () => ws?.readyState === WebSocket.OPEN, created, dataDir, workDir }));
finishOnSignal(finish);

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

  await step('Banners close with ✕, and results hide on their own', async () => {
    const r = await ev(`
      showBanner('Something went wrong.', 'Try again.');
      const closable = Boolean(dom.banner.querySelector('.banner-close'));
      dom.banner.querySelector('.banner-close').click();
      const closed = dom.banner.hidden;
      showBanner('Compressed 2 chats.', 'Find them under Archived.', { info: true, hideAfter: 300 });
      const info = dom.banner.classList.contains('info') && !dom.banner.hidden;
      await new Promise(r => setTimeout(r, 600));
      const gone = dom.banner.hidden;
      showBanner('A problem.');
      const errorStyle = !dom.banner.classList.contains('info');
      await new Promise(r => setTimeout(r, 600));
      const stays = !dom.banner.hidden;
      clearBanner();
      return { closable, closed, info, gone, errorStyle, stays };`);
    const bad = Object.entries(r).filter(([, v]) => !v).map(([k]) => k);
    if (bad.length) throw new Error(`failed: ${bad.join(', ')}`);
    return 'closed by ✕; result hid itself; a problem stays';
  });

  await step('Subagents: one row each, in launch order, the same live and from history', async () => {
    // Injected events, no chat: Agent 1 first, two commands, Agents 2–4, words, a command;
    // one report while its group is open, one after it closed, two after the turn ended.
    const ag = (i) => ({ description: `Audit area ${i}`, prompt: `Look at area ${i}`, subagent_type: 'general-purpose', run_in_background: true });
    const launched = (i) => ({ kind: 'tool-result', toolId: `a${i}`, text: `Async agent launched successfully. agentId: x${i}` });
    const done = (i) => ({ kind: 'task-result', toolId: `a${i}`, taskId: `t${i}`, status: 'completed', summary: `Agent "Audit area ${i}" completed`, result: `**Area ${i}** findings` });
    const listed = (ids) => ({ kind: 'background-tasks', tasks: ids.map((i) => ({ taskId: `t${i}`, taskType: 'local_agent', description: `Audit area ${i}`, subagentType: 'general-purpose' })) });
    const bash = (n, description) => [{ kind: 'tool-use', toolId: `b${n}`, name: 'Bash', input: { command: description, description } }, { kind: 'tool-result', toolId: `b${n}`, text: 'ok' }];
    const first = [
      { kind: 'assistant-text', text: 'Starting four audits.' },
      { kind: 'tool-use', toolId: 'a1', name: 'Agent', input: ag(1) },
      { kind: 'task-started', toolId: 'a1', taskId: 't1', description: 'Audit area 1' },
      launched(1), ...bash(1, 'Check status'), ...bash(2, 'Recent commits'),
      ...[2, 3, 4].flatMap((i) => [{ kind: 'tool-use', toolId: `a${i}`, name: 'Agent', input: ag(i) }, { kind: 'task-started', toolId: `a${i}`, taskId: `t${i}`, description: `Audit area ${i}` }, launched(i)]),
      listed([1, 2, 3, 4]), done(2), listed([1, 3, 4]),
      { kind: 'assistant-text', text: 'Audits launched; running the tests meanwhile.' },
    ];
    const rest = [
      { kind: 'tool-use', toolId: 'b3', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } },
      done(3), listed([1, 4]),
      { kind: 'tool-result', toolId: 'b3', text: 'ok' },
      { kind: 'assistant-text', text: 'Tests pass. Waiting on audits.' },
      { kind: 'turn-end', durationMs: 42000, costUsd: 0.1, subtype: 'success' },
      { kind: 'turn-start' }, done(1), listed([4]), { kind: 'turn-end', durationMs: 1000, costUsd: 0.01, subtype: 'success' },
      { kind: 'turn-start' }, done(4), listed([]), { kind: 'assistant-text', text: 'All audits are in.' },
      { kind: 'turn-end', durationMs: 3000, costUsd: 0.01, subtype: 'success' },
    ];
    const ROLE = { 'assistant-text': 'assistant', 'tool-use': 'tool-use', 'tool-result': 'tool-result', 'task-result': 'task-result' };
    const turns = [{ role: 'user', text: 'Run the four audits' }, ...[...first, ...rest].filter((e) => ROLE[e.kind]).map(({ kind, ...r }) => ({ role: ROLE[kind], ...r }))];
    // Agent rows, groups, lines and findings cards in page order, through any "Worked" fold; `full` adds the rest.
    const outline = (full) => ev(`
      const rows = (el) => [...el.querySelectorAll('.agent-row')].map((r) => r.querySelector('.card-sub').textContent.replace('Audit area ', 'A') + ':' + r.dataset.status);
      const tally = (el) => (el && !el.hidden ? ' · ' + el.textContent : '');
      const out = [];
      const walk = (parent) => {
        for (const t of parent.children) {
          if (!t.classList.contains('turn')) continue;
          for (const el of t.children) {
            if (el.matches('.work')) { if (${full}) out.push('WORKED' + tally(el.querySelector(':scope > .work-head > .agent-tally'))); walk(el.querySelector(':scope > .work-body')); }
            else if (el.matches('.steps')) out.push('GROUP{' + rows(el).join(' ') + '}' + tally(el.querySelector(':scope > .steps-head > .agent-tally')));
            else if (el.matches('.agent-row')) out.push('ROW ' + rows(t).join(' '));
            else if (el.matches('.agents-line')) out.push('LINE ' + el.textContent + ' <' + el.dataset.ids + '>');
            else if (el.matches('.findings-card, .task-card')) out.push('CARD ' + el.textContent.slice(0, 30));
            else if (${full} && el.matches('.bubble-assistant')) out.push('SAY ' + el.textContent.slice(0, 20));
            else if (${full} && el.matches('.card')) out.push('TOOL ' + el.querySelector('.card-sub').textContent);
          }
        }
      };
      walk(dom.messages);
      return out;`);
    const fresh = 'resetChatState(); clearMessages(); state.notFinalMarker = null;';
    const play = (events, buffer = false) => ev(`state.replayingBuffer = ${buffer}; try { for (const e of ${JSON.stringify(events)}) handleConversationEvent(e); } finally { state.replayingBuffer = false; } return true;`);
    const start = `${fresh} addUserMessage('Run the four audits', MAIN_LANE); startTurnGroup(MAIN_LANE); setBusy(true); return true;`;
    try {
      await ev(start);
      await play(first);
      const mid = await ev(`const g = [...document.querySelectorAll('#messages .steps')].find((s) => s.querySelector('.agent-row'));
        return { groups: [...document.querySelectorAll('#messages .agent-row')].map((r) => r.closest('.steps') === g),
          before: g?.closest('.turn').previousElementSibling?.querySelector(':scope > .bubble-assistant')?.textContent || null,
          tally: g?.querySelector('.agent-tally').hidden ? '' : g?.querySelector('.agent-tally').textContent,
          stops: g?.querySelectorAll('.agent-row .card-actions:not([hidden]) .task-stop').length };`);
      await play(rest);
      await ev('setBusy(false); return true;');
      const live = { agents: await outline(false), full: await outline(true) };
      const shown = await ev(`const lines = [...document.querySelectorAll('#messages .agents-line')]; lines.pop()?.click();
        await new Promise((r) => setTimeout(r, 100));
        return ['a1', 'a4'].map((id) => { const c = state.taskCards.get(id)?.card; return Boolean(c && !c.root.closest('[hidden]') && !c.body.hidden); });`);
      await ev(start);
      await play([...first, ...rest], true);
      const buffered = await outline(true);
      await ev(`${fresh} renderTurns(${JSON.stringify(turns)}, MAIN_LANE); return true;`);
      const stored = await outline(false);

      const want = ['GROUP{A1:done A2:done A3:done A4:done} · 4 agents done', 'LINE 1 agent finished · show <a3>', 'LINE 2 agents finished · show <a1 a4>'];
      if (mid.groups.length !== 4 || !mid.groups.every(Boolean)) throw new Error(`rows mid-turn: ${JSON.stringify(mid.groups)}`);
      if (mid.before !== 'Starting four audits.') throw new Error(`above the group: ${mid.before}`);
      if (mid.tally !== '3 of 4 agents running') throw new Error(`folded group tally "${mid.tally}"`);
      if (mid.stops !== 3) throw new Error(`${mid.stops} Stop buttons for 3 running`);
      if (JSON.stringify(live.agents) !== JSON.stringify(want)) throw new Error(`live: ${live.agents.join(' / ')}`);
      if (!live.full.includes('WORKED · 4 agents done')) throw new Error(`no tally on Worked: ${live.full.join(' / ')}`);
      if (!shown.every(Boolean)) throw new Error(`show did not open the rows: ${shown}`);
      if (JSON.stringify(buffered) !== JSON.stringify(live.full)) throw new Error(`parked replay: ${buffered.join(' / ')}`);
      if (JSON.stringify(stored) !== JSON.stringify(live.agents)) throw new Error(`saved history: ${stored.join(' / ')}`);
      return '4 rows in order in one group, 3 of 4 running → 4 done, one late line, same from a parked chat and from history';
    } finally {
      await ev('setBusy(false); await newChat({ keepFolder: true }); return true;');
    }
  });

  await step('Shortcuts: record keys, move them between commands, refuse reserved ones, reset', async () => {
    const press = async (code, key, modifiers) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, code, key, modifiers });
      await sleep(150);
    };
    const mac = await ev('return IS_MAC');
    const main = mac ? 4 : 2; // Meta on a Mac, Ctrl elsewhere
    const recordOn = (id) => ev(`openShortcuts(); document.querySelector('.shortcut-row[data-id="${id}"] .shortcut-keys').click(); return true;`);
    await recordOn('compact');
    await press('KeyJ', 'j', main | 1);
    const first = await ev('return state.shortcuts.compact');
    if (first !== 'CmdOrCtrl+Alt+J') throw new Error(`recorded ${first}`);
    if (process.env.SMOKE_SHOTS) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'shortcuts-sheet.png'), Buffer.from(shot.data, 'base64'));
    }
    await ev(`document.querySelector('.shortcut-row[data-id="compact"] .shortcut-keys').click(); return true;`);
    await press('KeyC', 'c', main);
    const refused = await ev(`return document.querySelector('.shortcut-row[data-id="compact"] .shortcut-note').textContent`);
    if (!/Copy/.test(refused)) throw new Error(`reserved key not refused: ${refused}`);
    await press('KeyN', 'n', main);
    const moved = await ev(`return { compact: state.shortcuts.compact, newChat: state.shortcuts['new-chat'], kbd: document.querySelector('#new-chat .kbd').hidden, note: document.querySelector('.shortcut-row[data-id="new-chat"] .shortcut-note').textContent }`);
    if (moved.compact !== 'CmdOrCtrl+N' || moved.newChat !== '' || !moved.kbd || !/went to/.test(moved.note)) throw new Error(JSON.stringify(moved));
    const saved = await ev('return (await bridge.bootstrap()).shortcuts');
    if (saved.compact !== 'CmdOrCtrl+N') throw new Error(`not saved: ${JSON.stringify(saved)}`);
    await ev(`document.querySelector('.shortcut-foot .btn').click(); await new Promise(r => setTimeout(r, 300)); return true;`);
    const after = await ev(`const r = { n: Object.keys(state.shortcuts).length, kbd: document.querySelector('#new-chat .kbd').textContent }; document.querySelector('.shortcuts-sheet .providers-head .icon-btn').click(); return r;`);
    if (after.n !== 0 || !after.kbd) throw new Error(`reset left ${JSON.stringify(after)}`);
    return `recorded, ⌘C refused, ⌘N moved and saved, reset to ${after.kbd}`;
  });

  // Haiku at low effort, in a scratch folder, asking each time.
  await ev(`dom.dialog.hidden = true; state.chosenModel = state.defaultModel = 'haiku'; state.effort = state.defaultEffort = 'low'; state.permissionMode = 'default'; state.topicCheck = 'off'; state.autoReview = ${process.argv.includes('--review') ? "'turn'" : "'off'"}; await setCwd(${JSON.stringify(workDir)}); await newChat({ keepFolder: true }); return true;`);

  await step('A reply streams and finishes', async () => {
    await ev(`dom.input.value = 'Reply with exactly the word SMOKE-OK and nothing else.'; await send(); return true;`);
    await until('state.busy === false && [...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("SMOKE-OK"))');
    await remember();
    const foot = await ev('return document.querySelector("#messages .turn-foot")?.textContent || ""');
    if (!foot.includes('$')) throw new Error('no cost footer');
    return foot.trim();
  });

  await step('A new chat gets a title after its first reply, the sidebar shows it, and its Claude Code session has the same name', async () => {
    const key = await ev('return (state.activeProfileId || state.profileId) + ":" + state.activeSessionId');
    const sessionId = key.slice(key.indexOf(':') + 1);
    const control = await ev(`return document.getElementById('auto-titles-select')?.value || null`);
    if (control !== 'on') throw new Error(`Automatic chat names control shows ${control}`);
    // The sidebar row, once the automatic name lands (written after the turn ends).
    const rowTitle = () => ev(`return document.querySelector('#sidebar .session-item[data-session-key="${key}"] .session-title')?.textContent || null`);
    const sidebar = await until(`(() => { const s = state.sessionsByKey.get(${JSON.stringify(key)}); return s && s.titleSource !== 'prompt' && s.title; })()`, { timeout: 60_000 });
    // The CLI's live-session record, read only: <config>/sessions/<pid>.json for one of the app's own CLI processes.
    const config = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const liveRecord = () => {
      const pids = JSON.parse(fs.existsSync(path.join(dataDir, 'children.json')) ? fs.readFileSync(path.join(dataDir, 'children.json'), 'utf8') : '[]').map((c) => c.pid);
      for (const pid of pids) {
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(config, 'sessions', `${pid}.json`), 'utf8'));
          if (rec.sessionId === sessionId) return rec;
        } catch {}
      }
      return null;
    };
    let rec = liveRecord();
    for (let i = 0; i < 20 && rec?.name !== sidebar; i += 1) {
      await sleep(250);
      rec = liveRecord();
    }
    if (!rec) throw new Error('no live-session record for the chat\'s CLI');
    if (rec.name !== sidebar) throw new Error(`sidebar "${sidebar}", Claude Code "${rec.name}" (${rec.nameSource})`);
    // Claude Code may title the session itself a little later: ours must stay.
    await sleep(5000);
    rec = liveRecord();
    const row = await rowTitle();
    const now = await ev(`return state.sessionsByKey.get(${JSON.stringify(key)})?.title`);
    if (rec?.name !== sidebar || now !== sidebar || (row && row !== sidebar)) {
      throw new Error(`after 5 s: sidebar "${now}", row "${row}", Claude Code "${rec?.name}" (${rec?.nameSource}), named "${sidebar}"`);
    }
    return `"${sidebar}" in the sidebar and in Claude Code (${rec.nameSource}), still after 5 s`;
  });

  await step('A file edit asks for permission, shows a diff, folds the turn', async () => {
    await ev(`dom.input.value = 'First use Bash to run: ls . Then use the Write tool to create hello.txt in the current folder containing exactly: hi. Then reply DONE.'; await send(); return true;`);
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

  await step('⊟ folds every step, unfolds when all are folded; ⌥-click and the menu too', async () => {
    // Real mouse events at the button, so a covering element or a lost handler shows up.
    const clickFold = async (alt = false) => {
      const [x, y] = await ev('const r = document.getElementById("fold-btn").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];');
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers: alt ? 1 : 0 });
      await sleep(150);
    };
    const shown = () => ev(`const bodies = [...document.querySelectorAll('#messages .work-body, #messages .steps-body')];
      return { n: bodies.length, open: bodies.filter(b => !b.hidden).length, cards: [...document.querySelectorAll('#messages .card-body')].filter(b => !b.hidden && b.offsetParent).length };`);
    const r = {};
    await ev("MENU_COMMANDS['expand-steps'](); return true;");
    r.menuExpand = await shown();
    await clickFold();
    r.collapse = await shown();
    await clickFold();
    r.again = await shown();
    await ev("MENU_COMMANDS['collapse-steps'](); return true;");
    r.menuCollapse = await shown();
    await clickFold(true);
    r.altClick = await shown();
    await ev("setTranscriptOpen(false); return true;");
    if (!r.menuExpand.n) throw new Error('no step groups to fold');
    const all = (s) => s.open === s.n;
    const none = (s) => s.open === 0 && s.cards === 0;
    const bad = [all(r.menuExpand) || 'menu expand', none(r.collapse) || '⊟ collapse', all(r.again) || '⊟ on folded', none(r.menuCollapse) || 'menu collapse', all(r.altClick) || '⌥-click']
      .filter((v) => v !== true);
    if (bad.length) throw new Error(`failed: ${bad.join(', ')} ${JSON.stringify(r)}`);
    return `${r.menuExpand.n} group(s) folded and unfolded`;
  });

  await step('The turn keeps a visible outline of what was done', async () => {
    const outline = await ev('const o = [...document.querySelectorAll("#messages .turn-outline")].pop(); return o && !o.closest("[hidden]") ? o.querySelectorAll("li").length + ":" + o.querySelector(".outline-title").textContent : null');
    if (!outline) throw new Error('no outline, or it is hidden in the folded details');
    return outline;
  });

  await step('Spend rows open a breakdown', async () => {
    const opened = await ev('const row = [...dom.spend.querySelectorAll(".spend-row")].find(r => r.textContent.includes("Today")); row.click(); await new Promise(r => setTimeout(r, 100)); return [...dom.spend.querySelectorAll(".spend-detail-title")].map(t => t.textContent).join(" | ")');
    await ev('state.spendOpen = null; renderSpend(); return true;');
    if (!/token type/.test(opened)) throw new Error(`breakdown showed: ${opened || 'nothing'}`);
    return opened;
  });

  if (process.argv.includes('--review')) {
    await step('Changed files are reviewed when the turn ends', async () => {
      await until('[...document.querySelectorAll("#messages .auto-review")].some(c => c.querySelector(".review-body"))', { timeout: 180_000 });
      return await ev('return [...document.querySelectorAll("#messages .auto-review .review-cost")].pop()?.textContent || "reviewed"');
    });
  }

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

  await step('A sub-chat card starts a titled chat under this one, with its brief', async () => {
    await ev(`await newChat({ keepFolder: true }); dom.input.value = 'Use the propose_sub_chat tool exactly once, with the title "Smoke sub-chat" and the brief "Reply with exactly the word SUB-OK and nothing else." Then follow what the tool tells you.'; await send(); return true;`);
    await until('document.querySelector("#messages .sub-chat-card:not(.resolved) .btn-accent")');
    await remember();
    const parent = await ev('return (state.activeProfileId || state.profileId) + ":" + state.activeSessionId');
    if (process.env.SMOKE_SHOTS) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'sub-chat-card.png'), Buffer.from(shot.data, 'base64'));
    }
    await ev('document.querySelector("#messages .sub-chat-card:not(.resolved) .btn-accent").click(); return true;');
    await until(`state.activeSessionId && (state.activeProfileId || state.profileId) + ':' + state.activeSessionId !== ${JSON.stringify(parent)} && !state.busy && [...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("SUB-OK"))`);
    await remember();
    const child = await ev('return (state.activeProfileId || state.profileId) + ":" + state.activeSessionId');
    await until(`state.forks[${JSON.stringify(child)}] === ${JSON.stringify(parent)}`, { timeout: 5_000 });
    await until(`state.sessionsByKey.get(${JSON.stringify(child)})?.title === 'Smoke sub-chat'`, { timeout: 30_000 });
    await until(`state.parentByChild.get(${JSON.stringify(child)}) === ${JSON.stringify(parent)}`, { timeout: 20_000 });
    // The chat that proposed it kept going in the background; back to it, the card offers the way over.
    await until('[...state.views.values()].some(v => v.status === "done") || ![...state.views.values()].length', { timeout: 60_000 });
    const parked = await ev(`return Boolean([...state.views.values()].find(v => (v.saved.activeProfileId || v.saved.profileId) + ':' + v.saved.activeSessionId === ${JSON.stringify(parent)}))`);
    await ev(`const v = [...state.views.values()].find(v => (v.saved.activeProfileId || v.saved.profileId) + ':' + v.saved.activeSessionId === ${JSON.stringify(parent)}); if (v) await resumeParked(v); else await openSession(state.sessionsByKey.get(${JSON.stringify(parent)})); return true;`);
    const card = await ev('const c = document.querySelector("#messages .sub-chat-card.started"); return c ? c.textContent : ""');
    if (!/Started as a sub-chat: Smoke sub-chat/.test(card)) throw new Error(`parent card: ${card || 'missing'}`);
    const brief = await ev(`await openSubChat(document.querySelector("#messages .sub-chat-card.started")); return document.querySelector("#messages .bubble-user")?.textContent || ""`);
    if (!/SUB-OK/.test(brief)) throw new Error(`Open sub-chat showed: ${brief.slice(0, 80)}`);
    return `nested and titled; parent ${parked ? 'ran on in the background' : 'had finished'}; Open goes back to it`;
  });

  await step('Each chat keeps its own model and effort', async () => {
    const first = [...created][0];
    await ev(`await newChat({ keepFolder: true }); await chooseModel({ model: 'sonnet', effort: 'medium' }); return true;`);
    const reopened = await ev(`await openSession(state.sessionsByKey.get(${JSON.stringify(first)})); return [state.chosenModel, state.effort].join('/');`);
    const fresh = await ev(`await newChat({ keepFolder: true }); return [state.chosenModel, state.effort].join('/');`);
    // Back to the cheap defaults for the steps that follow.
    await ev(`state.chosenModel = state.defaultModel = 'haiku'; state.effort = state.defaultEffort = 'low'; renderModelPicker(); return true;`);
    if (reopened !== 'haiku/low') throw new Error(`reopened chat came back on ${reopened}`);
    if (fresh !== 'sonnet/medium') throw new Error(`a new chat started on ${fresh}, not the last pick`);
    return `reopened ${reopened}, new chat ${fresh}`;
  });

  await step('A big chat back after its cache expired offers to compact first', async () => {
    // Pretend the open chat is large and was last used two hours ago; nothing is sent.
    const shown = await ev(`
      await openSession(state.sessionsByKey.get(${JSON.stringify([...created][0])}));
      const saved = { usage: state.contextUsage, last: state.lastActivity };
      state.contextUsage = { ...(state.contextUsage || {}), totalTokens: 90000, maxTokens: 200000 };
      state.lastActivity = Date.now() - 2 * 3600_000;
      state.coldCompact = true;
      const went = await sendAfterColdCheck('Next step please');
      const card = document.querySelector('#messages .cold-nudge');
      const text = card ? card.textContent : '';
      card?.closest('.turn')?.remove();
      state.contextUsage = saved.usage; state.lastActivity = saved.last;
      return went ? 'sent without asking' : text;`);
    if (!/cache has expired/.test(shown)) throw new Error(shown || 'no card');
    return 'card offered';
  });

  await step('After a push, the next message is offered a new chat', async () => {
    // Pretend a push just succeeded in this chat; nothing is sent.
    const shown = await ev(`
      await openSession(state.sessionsByKey.get(${JSON.stringify([...created][0])}));
      const saved = { usage: state.contextUsage, mode: state.topicCheck };
      state.contextUsage = { ...(state.contextUsage || {}), totalTokens: 45000, maxTokens: 200000 };
      state.topicCheck = 'push'; state.pushed = true;
      const went = await sendHereOrNew('Now fix the login page');
      const card = document.querySelector('#messages .topic-nudge');
      const text = card ? card.textContent : '';
      card?.closest('.turn')?.remove();
      state.contextUsage = saved.usage; state.topicCheck = saved.mode;
      return went ? 'sent without asking' : text;`);
    if (!/pushed/.test(shown)) throw new Error(shown || 'no card');
    return 'card offered';
  });

  await step('Opening a chat starts exactly one Claude Code process', async () => {
    const first = [...created][0];
    // Several parts of the window ask for the chat at once when it opens.
    await ev(`await newChat({ keepFolder: true }); ${DROP_KEPT} return true;`);
    for (const end = Date.now() + 8000; tracked() && Date.now() < end; ) await sleep(250);
    await ev(`const s = state.sessionsByKey.get(${JSON.stringify(first)}); await Promise.all([openSession(s), ensureConversation(), refreshContextUsage(), refreshConnectors()]); return true;`);
    await sleep(3000);
    const n = tracked();
    if (n !== 1) throw new Error(`${n} processes for one open chat`);
    return '1 process';
  });

  if (process.argv.includes('--review')) {
    await step('Review this diff runs once, then comes from the cache', async () => {
      const args = `{ profileId: state.profileId, cwd: ${JSON.stringify(workDir)}, filePath: 'hello.txt', diff: '+hi', snippets: [], whole: true }`;
      const r1 = await ev(`return await bridge.reviewDiff(${args});`, { timeout: 180_000 });
      const r2 = await ev(`return await bridge.reviewDiff(${args});`);
      if (!r1.ok) throw new Error(r1.error);
      if (!r2.cached || r2.costUsd !== 0 || r2.text !== r1.text) throw new Error('the second review was not served from the cache');
      return `first $${(r1.costUsd || 0).toFixed(4)}${r1.partial ? ' (partial)' : ''}, second cached`;
    });
  }

  await step('A queued message can be taken back with ×', async () => {
    await ev(`await newChat({ keepFolder: true }); dom.input.value = 'Write the numbers 1 to 150, one per line, then the word END.'; await send(); return true;`);
    await until('state.busy === true', { timeout: 20_000 });
    await ev(`dom.input.value = 'Reply with the word BANANA only.'; await send(); return true;`);
    await until('document.querySelector("#messages .bubble-user.queued .queued-cancel")', { timeout: 20_000 });
    await ev('document.querySelector("#messages .bubble-user.queued .queued-cancel").click(); return true;');
    await until('!document.querySelector("#messages .bubble-user.queued")', { timeout: 10_000 });
    await until('state.busy === false', { timeout: 90_000 });
    await remember();
    const banana = await ev('return [...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("BANANA"))');
    if (banana) throw new Error('the taken-back message ran anyway');
    return 'taken back, never ran, not left working';
  });

  await step('A message read mid-reply does not leave the chat stuck working', async () => {
    await ev(`await newChat({ keepFolder: true }); dom.input.value = 'First run this with Bash: sleep 6 . Then reply DONE-A.'; await send(); return true;`);
    // Sent while the command runs, Claude Code hands it to Claude at its next step.
    await until('[...document.querySelectorAll("#messages .card .card-status, #messages .card [class*=status]")].some(s => /running/.test(s.textContent))', { timeout: 60_000 });
    await ev(`dom.input.value = 'Also include the word DONE-B in your reply.'; await send(); return true;`);
    await until('state.busy === false', { timeout: 90_000 });
    await remember();
    const how = await ev('const b = [...document.querySelectorAll("#messages .bubble-user")].pop(); return b.classList.contains("read-mid-reply") ? "read mid-reply" : b.classList.contains("queued") ? "still marked queued" : "ran as its own turn"');
    if (how === 'still marked queued') throw new Error(how);
    return `${how}, then idle`;
  });

  await step('A subagent gets one row: running, then done with its findings', async () => {
    await ev(`await newChat({ keepFolder: true });
      window.__pills = [];
      new MutationObserver(() => { const p = document.querySelector('#messages .agent-row .agent-pill'); if (p && window.__pills[window.__pills.length - 1] !== p.textContent) window.__pills.push(p.textContent); })
        .observe(dom.messages, { subtree: true, childList: true, characterData: true });
      dom.input.value = 'Use the Agent tool once, subagent_type general-purpose, description "List files", prompt "List the files in the current folder and reply with their names." Then reply DONE.';
      await send(); return true;`);
    await until('state.busy === false', { timeout: 120_000 });
    await remember();
    const r = await ev('const c = document.querySelector("#messages .agent-row"); return { pills: window.__pills, rows: document.querySelectorAll("#messages .agent-row").length, extra: document.querySelectorAll("#messages .task-card, #messages .findings-card").length, body: c ? c.querySelector(".agent-findings").textContent.length : 0, panel: dom.bgTasks.textContent }');
    if (!r.pills.length) throw new Error('no subagent row');
    if (r.rows !== 1 || r.extra) throw new Error(`${r.rows} rows and ${r.extra} other cards for one subagent`);
    if (r.pills[r.pills.length - 1] !== 'done') throw new Error(`row ended as ${r.pills.join(' → ')}`);
    if (!r.body) throw new Error('no findings in the row');
    if (!/1 finished|done/.test(r.panel)) throw new Error(`panel: ${r.panel}`);
    return `${r.pills.join(' → ')}, ${r.body} chars of findings, listed in the panel`;
  });

  await step('A chat keeps running in the background and comes back', async () => {
    await ev(`await newChat({ keepFolder: true }); ${DROP_KEPT} dom.input.value = 'Write the numbers 1 to 40, one per line, then the word END.'; await send(); return true;`);
    await until('state.busy === true', { timeout: 20_000 });
    await ev('await newChat({ keepFolder: true }); return true;');
    if ((await ev('return state.views.size')) !== 1) throw new Error('the running chat was not parked');
    await until('[...state.views.values()][0]?.status === "done"');
    await ev('const v = [...state.views.values()][0]; v.saved.activeSessionId && null; await resumeParked(v); return true;');
    await remember();
    await until('[...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("END"))', { timeout: 10_000 });
    return 'parked, finished, restored';
  });

  await step('A running background chat stays listed while it is on screen', async () => {
    await ev(`await newChat({ keepFolder: true }); ${DROP_KEPT} dom.input.value = 'Write the numbers 1 to 200, one per line, then the word END.'; await send(); return true;`);
    await until('state.busy === true', { timeout: 20_000 });
    await ev('await newChat({ keepFolder: true }); return true;');
    const r = await ev(`const v = [...state.views.values()][0];
      if (!v || v.status !== 'working') return { skipped: true, key: v?.saved.activeSessionId ? (v.saved.activeProfileId || v.saved.profileId) + ':' + v.saved.activeSessionId : null };
      await resumeParked(v);
      const row = () => dom.sessionList.querySelector('.bg-chat.on-screen');
      const listed = Boolean(row()), busy = state.busy, conv = state.conversationId;
      row()?.click();
      await new Promise(r => setTimeout(r, 200));
      return { listed, busy, same: state.conversationId === conv, parked: state.views.size };`);
    if (r.skipped) {
      if (r.key) created.add(r.key);
      return 'finished before it could be opened; nothing to check';
    }
    if (r.busy && !r.listed) throw new Error('the running chat left "In the background" when opened');
    if (!r.same || r.parked) throw new Error('clicking its row again switched chats');
    await remember();
    await until('!state.busy', { timeout: 60_000 });
    await until('!dom.sessionList.querySelector(".bg-chat.on-screen")', { timeout: 5_000 });
    return r.busy ? 'listed while working, gone once finished' : 'finished as it opened';
  });

  await step('A message sent while the pushing turn runs is queued, with no new-chat card', async () => {
    // Pretend a push is still running in this chat; nothing is sent.
    const r = await ev(`
      await openSession(state.sessionsByKey.get(${JSON.stringify([...created][0])}));
      const saved = { usage: state.contextUsage, mode: state.topicCheck, pushed: state.pushed, busy: state.busy };
      state.contextUsage = { ...(state.contextUsage || {}), totalTokens: 45000, maxTokens: 200000 };
      state.topicCheck = 'push'; state.pushed = true; state.busy = true;
      const card = () => document.querySelector('#messages .topic-nudge');
      const whileBusy = { went: Boolean(await sendHereOrNew('Now fix the login page')), card: Boolean(card()), pushed: state.pushed };
      state.busy = false;
      const after = { went: Boolean(await sendHereOrNew('Now fix the login page')), card: Boolean(card()) };
      card()?.closest('.turn')?.remove();
      state.contextUsage = saved.usage; state.topicCheck = saved.mode; state.pushed = saved.pushed; state.busy = saved.busy;
      return { whileBusy, after };`);
    if (!r.whileBusy.went) throw new Error('held back while the push ran');
    if (r.whileBusy.card) throw new Error('offered a new chat while the push ran');
    if (!r.whileBusy.pushed) throw new Error('the push was forgotten by the queued message');
    if (r.after.went || !r.after.card) throw new Error('no new-chat card once the push turn ended');
    return 'queued while running, card after';
  });

  await step('New chat while a chat is starting: its message is not sent into the next chat', async () => {
    await ev(`await newChat({ keepFolder: true }); ${DROP_KEPT} return true;`);
    for (const end = Date.now() + 8000; tracked() && Date.now() < end; ) await sleep(250);
    if (tracked()) throw new Error(`${tracked()} process(es) still tracked before the step`);
    await ev(`dom.input.value = 'Reply with exactly the word ONE.';
      const sending = send();
      await newChat({ keepFolder: true });
      await sending;
      return true;`);
    await sleep(5000);
    const r = await ev(`return {
      conv: state.conversationId || null,
      bubbles: document.querySelectorAll('#messages .bubble-user').length,
      box: dom.input.value,
      notice: [...document.querySelectorAll('#messages .notice')].some((n) => /Not sent/.test(n.textContent)),
    };`);
    const left = tracked();
    await ev(`dom.input.value = ''; resizeInput(); saveDraft(''); return true;`);
    if (r.conv) throw new Error('a chat started on screen');
    if (r.bubbles) throw new Error('the message was sent into the new chat');
    if (!/ONE/.test(r.box)) throw new Error(`the composer holds "${r.box}"`);
    if (!r.notice) throw new Error('no "Not sent" notice');
    if (left !== 0) throw new Error(`${left} process(es) left running`);
    return 'kept in the composer with a notice, nothing started';
  });

  await step('Closing every chat stops every Claude Code process', async () => {
    // A chat still working asks "Stop this chat?": the test answers it, never the person.
    await ev(`await newChat({ keepFolder: true });
      for (const v of [...state.views.values()]) { const closing = closeParked(v); if (!dom.dialog.hidden) dom.dialogOk.click(); await closing; }
      return true;`);
    const end = Date.now() + 8000;
    let left = -1;
    while (Date.now() < end) {
      left = tracked();
      if (left === 0) break;
      await sleep(250);
    }
    if (left !== 0) throw new Error(`${left} process group(s) still tracked`);
    return 'none left';
  });

  await step('A new chat appears in Recent after its first reply, and after a restart', async () => {
    const inRecent = (key) => `(state.sidebarMode === 'recent' || setSidebarMode('recent'), state.filter === '' || (state.filter = '', renderSessions()), dom.sessionList.querySelector('.session-row [data-session-key=' + JSON.stringify(${JSON.stringify(key)}) + ']'))`;
    await ev(`await newChat({ keepFolder: true }); ${DROP_KEPT} dom.input.value = 'Reply with exactly the word RECENT-OK and nothing else.'; await send(); return true;`);
    await until('state.busy === false && [...document.querySelectorAll("#messages .bubble-assistant")].some(b => b.textContent.includes("RECENT-OK"))');
    const key = await ev(`return (state.activeProfileId || state.profileId) + ':' + state.activeSessionId;`);
    created.add(key);
    await until(inRecent(key), { timeout: 20_000 }).catch(() => {
      throw new Error('not in Recent after its first reply');
    });
    // Quit with no chat open, so no Claude Code process outlives the app.
    await ev(`await newChat({ keepFolder: true });
      for (const v of [...state.views.values()]) { const closing = closeParked(v); if (!dom.dialog.hidden) dom.dialogOk.click(); await closing; }
      return true;`);
    for (const end = Date.now() + 8000; tracked() && Date.now() < end; ) await sleep(250);
    ws.close();
    app.kill('SIGTERM');
    for (const end = Date.now() + 8000; app.exitCode === null && app.signalCode === null && Date.now() < end; ) await sleep(100);
    if (app.exitCode === null && app.signalCode === null) throw new Error('the app did not quit');
    await launch();
    await connect();
    await until('document.readyState === "complete" && window.api && state.profiles.length');
    await until(inRecent(key), { timeout: 30_000 }).catch(() => {
      throw new Error('not in Recent after a restart');
    });
    return 'listed after the reply and after reopening the app';
  });

  await step('A dropped image and a pasted screenshot both get chips, with a compression tooltip', async () => {
    // A real 2400x1600 PNG on disk, attached through the function the drop handler calls.
    const w = 2400, h = 1600, raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w * 3; x += 1) raw[y * (w * 3 + 1) + 1 + x] = (x * 7 + y * 3) & 255;
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    const dropped = path.join(workDir, 'dropped-big.png');
    fs.writeFileSync(dropped, png);
    await ev(`state.attachments = []; addAttachments(${JSON.stringify([dropped])});`);
    const tip = await until(`(() => { const t = document.querySelector('#attachments .attachment span')?.title || ''; return t.includes('→') ? t : ''; })()`, { timeout: 15_000 });
    if (!/1568|1[0-4]\d\d×/.test(tip) || !tip.includes('tokens')) throw new Error(`tooltip: ${tip}`);
    // A paste event holding a small PNG, as a screenshot would.
    await ev(`state.attachments = [];
      const c = document.createElement('canvas'); c.width = 40; c.height = 30; c.getContext('2d').fillRect(0, 0, 40, 30);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
      dom.input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));`);
    const chip = await until(`(() => { const t = document.querySelector('#attachments .attachment span')?.title || ''; return /pasted-\\d+\\.png/.test(t) ? t : ''; })()`, { timeout: 15_000 });
    // Text pastes are left alone.
    const plain = await ev(`const dt = new DataTransfer(); dt.setData('text/plain', 'hello'); const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); dom.input.dispatchEvent(e); state.attachments = []; renderAttachments(); return e.defaultPrevented;`);
    if (plain) throw new Error('a text paste was intercepted');
    return `${tip.split('\n').pop()}; pasted: ${chip.split('\n')[0].split('/').pop()}`;
  });

  await step('No script errors during the run', async () => {
    if (errors.length) throw new Error(errors[0]);
  });
} catch (err) {
  failed('Smoke test could not run', String(err.message || err).split('\n')[0]);
} finally {
  // Close every chat, delete what the test created, then the scratch folders.
  const c = await finish().catch((err) => ({ error: String(err.message || err) }));
  if (c.error || c.left) failed('Every chat the test made is deleted', c.error || 'its history folder is still there');
  else {
    const stray = c.removed ? `; ${c.removed} more found in its history folder and removed (${c.untracked} never tracked, ${c.removed - c.untracked} back after deleting)` : '';
    pass('Every chat the test made is deleted', `${c.deleted} through the app${stray}${c.late ? `; ${c.late} written after quitting, removed` : ''}`);
  }

  const bad = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✔' : '✖'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  console.log(bad.length ? `\n${bad.length} of ${results.length} checks failed.` : `\nAll ${results.length} checks passed.`);
  if (bad.length && process.env.SMOKE_VERBOSE) console.log(appLog.slice(-2000));
  process.exit(bad.length ? 1 : 0);
}
