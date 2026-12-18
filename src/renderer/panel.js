'use strict';
/*
 * Info panel: context use and the compact nudge, model and effort pickers,
 * background tasks and output files, the status line, and the theme.
 * Agents and skills with a Reload button, and the output style picker, are
 * built here (their section is added to the panel at load).
 * Its other sections have their own files, loaded right after this one:
 * panel-connectors.js (connector rows and the Connectors sheet),
 * panel-connector-popover.js (one connector's details and sign-in), and
 * panel-spend.js (spend, plan usage and rate limits).
 */

const { modelLabel, modelName } = window.Format;

/* ---------------------------- context use ---------------------------- */

/** The colour of each context category, a `--ctx-*` variable per theme in styles.css. */
const CTX_COLORS = {
  Messages: 'messages',
  'MCP tools': 'mcp-tools',
  'System tools': 'system-tools',
  'System prompt': 'setup',
  Skills: 'setup',
  'Memory files': 'setup',
  'MCP server instructions': 'setup',
  'Since last update': 'recent',
  'Autocompact buffer': 'buffer',
  'Free space': 'free',
};
const ctxColor = (row) =>
  `var(--ctx-${CTX_COLORS[row.name] || (row.kind === 'free' ? 'free' : row.kind === 'buffer' ? 'buffer' : 'other')})`;

function renderContextUsage() {
  const usage = state.contextUsage;
  if (!usage || usage.error) {
    dom.ctxPct.textContent = '—';
    dom.ctxTokens.textContent = usage?.error ? 'unavailable' : '';
    dom.ctxBar.innerHTML = '';
    dom.ctxList.innerHTML = `<div class="panel-empty">${escapeHtml(usage?.error || 'Start a chat to measure context.')}</div>`;
    dom.ctxUntil.textContent = '';
    dom.slCtx.textContent = '—';
    dom.slMeter.firstElementChild.style.width = '0%';
    return;
  }

  const { total, max, pct } = Spend.contextNumbers(usage);
  dom.ctxPct.textContent = `${pct}% used`;
  dom.ctxTokens.textContent = `${formatTokens(total)} / ${formatTokens(max)}`;
  if (usage.model && !state.model) state.model = usage.model;

  const rows = (usage.categories || []).filter((r) => r.tokens > 0);
  dom.ctxBar.innerHTML = '';
  for (const row of rows) {
    const seg = node('span');
    seg.style.width = `${Math.max(0, (row.tokens / max) * 100)}%`;
    seg.style.background = ctxColor(row);
    seg.title = `${row.name}: ${formatTokens(row.tokens)}`;
    dom.ctxBar.appendChild(seg);
  }

  dom.ctxList.innerHTML = '';
  for (const row of rows) {
    const item = node('div', 'ctx-item');
    const swatch = node('span', 'ctx-swatch');
    swatch.style.background = ctxColor(row);
    const name = node('span', 'ctx-name');
    name.textContent = row.name;
    const tok = node('span', 'ctx-tok');
    tok.textContent = formatTokens(row.tokens);
    const share = node('span', 'ctx-share');
    share.textContent = `${((row.tokens / max) * 100).toFixed(1)}%`;
    item.append(swatch, name, tok, share);
    dom.ctxList.appendChild(item);
  }

  const free = (usage.categories || []).find((r) => r.kind === 'free');
  dom.ctxUntil.textContent = free ? `${formatTokens(free.tokens)} until auto-compact` : '';

  dom.slCtx.textContent = `${pct}%`;
  dom.slMeter.firstElementChild.style.width = `${Math.min(100, pct)}%`;
  dom.slMeter.classList.toggle('warn', pct >= 70 && pct < 90);
  dom.slMeter.classList.toggle('bad', pct >= 90);
}

async function refreshContextUsage(detail = 'summary') {
  // Asking for the numbers is itself a reason to attach to the session, so the
  // refresh button reports real usage instead of telling you to start a chat.
  if (!state.conversationId && !(await ensureConversation())) {
    state.contextUsage = null;
    return renderContextUsage();
  }
  const id = state.conversationId;
  const result = await bridge.getContextUsage({ conversationId: id, detail });
  // The user may have switched chats while this was out; its numbers are not theirs.
  if (state.conversationId !== id) return;
  state.contextUsage = result.ok ? result.usage : { error: result.error };
  renderContextUsage();
  renderStatusLine();
  maybeNudgeCompact();
  // Attaching and each turn's end come through here; refreshPlan throttles itself.
  refreshPlan();
}

/** Share of the auto-compact point at which a chat is offered a compaction. */
const NUDGE_AT = 0.7;

/** Tokens in context now, and where auto-compact runs: the window, or the earlier point set here. */
function compactProgress() {
  const n = Spend.contextNumbers(state.contextUsage);
  if (!n?.window) return null;
  return { total: n.total, at: state.compactAt ? Math.min(n.window, state.compactAt) : n.window };
}

/**
 * A long chat re-sends its whole history every turn. Nearing the compact
 * point, offer the two cheap ways out: compact with steering, or start fresh.
 * It offers again after the chat drops back below, as it does after a compaction.
 */
function maybeNudgeCompact() {
  const p = compactProgress();
  if (!p) return;
  if (p.total < p.at * NUDGE_AT) {
    state.nudged = false;
    return;
  }
  if (state.nudged || state.busy) return;
  state.nudged = true;
  nudgeCard('', `This chat holds ${formatTokens(p.total)} tokens, and every turn re-sends them. Compact it, or start a new chat for a new task.`, [
    { label: 'Compact chat', accent: true, run: () => compactChat() },
    // Kept: the card goes with this chat, which may carry on in the background.
    { label: 'New chat', keep: true, run: () => newChat({ keepFolder: true }) },
  ]);
}

/** Compact the open chat; `instructions` (from `/compact <text>`) steer the summary. */
async function compactChat(instructions) {
  if (!state.conversationId || state.busy) return;
  const text = typeof instructions === 'string' ? instructions.trim() : '';
  const id = state.conversationId;
  const result = await bridge.compact({ conversationId: id, ...(text ? { instructions: text } : {}) });
  // The 'compact' events draw the progress card (handleCompactEvent).
  if (result.ok && state.conversationId === id) setBusy(true);
}

/* ------------------------- model and effort ------------------------- */

function renderModelPicker() {
  const select = dom.modelSelect;
  const current = state.chosenModel || '';
  select.innerHTML = '';
  const def = node('option');
  def.value = '';
  def.textContent = "Claude Code's default model";
  if (state.model) def.title = `Your CLI setting, now ${state.model}`;
  select.appendChild(def);
  // The SDK lists its own "default" entry; ours already stands for it.
  const offered = state.models.filter((m) => m.value !== 'default');
  // Until a chat has started there is no list from the backend yet, so offer
  // the three tiers: every provider maps these aliases to its own names.
  const tiers = [{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' }];
  const fallback = current && !tiers.some((t) => t.value === current) ? [...tiers, { value: current, label: current }] : tiers;
  const known = offered.length ? offered : fallback;
  for (const m of known) {
    const opt = node('option');
    opt.value = m.value;
    // On a gateway or cloud, show the provider's own name for the model too.
    opt.textContent = modelLabel(m);
    opt.title = [m.description, m.resolved !== m.value && modelLabel(m) !== m.label ? m.resolved : ''].filter(Boolean).join('\n');
    select.appendChild(opt);
  }
  select.value = current;

  // Only the effort levels the chosen model accepts, so Haiku is never sent `max`.
  const model = state.models.find((m) => m.value === current);
  const allowed = model && model.efforts.length ? new Set(model.efforts) : null;
  for (const opt of dom.effortSelect.options) {
    opt.hidden = Boolean(opt.value && allowed && !allowed.has(opt.value));
  }
  if (state.effort && allowed && !allowed.has(state.effort)) state.effort = null;
  dom.effortSelect.value = state.effort || '';
}

async function loadModels() {
  refreshAgentsAndSkills();
  const current = currentProfileId();
  // Each provider has its own list; reload after a switch instead of showing the last one's.
  if (!state.conversationId || (state.models.length && state.modelsFor === current)) return;
  const id = state.conversationId;
  const result = await bridge.listModels({ conversationId: id });
  if (state.conversationId !== id) return;
  if (result.ok && result.models.length) {
    state.modelsFor = currentProfileId();
    state.models = result.models;
    renderModelPicker();
    renderStatusLine();
  }
}

/** Put this chat's own model and effort in the pickers, or the defaults for one never set. */
function useChatModel() {
  const saved = state.activeSessionId ? state.chatModels[chatKey()] : null;
  state.chosenModel = saved ? saved.model || null : state.defaultModel;
  state.effort = saved ? saved.effort || null : state.defaultEffort;
  renderModelPicker();
}

async function chooseModel({ model, effort }) {
  if (model !== undefined) state.chosenModel = model || null;
  if (effort !== undefined) state.effort = effort || null;
  renderModelPicker();
  // Saved for this chat, and as the start for new chats.
  state.defaultModel = state.chosenModel;
  state.defaultEffort = state.effort;
  state.chatModels[choiceKey()] = { ...state.chatModels[choiceKey()], model: state.chosenModel, effort: state.effort };
  bridge.setPrefs({ model: state.chosenModel, effort: state.effort, chatModels: state.chatModels });
  if (state.conversationId) {
    await bridge.setModel({
      conversationId: state.conversationId,
      ...(model !== undefined ? { model: state.chosenModel } : {}),
      ...(effort !== undefined ? { effort: state.effort } : {}),
    });
  }
}

/* ------------------- agents, skills and output style ------------------- */

/** What the chat offers: { chat, agents, skills, styles: { current, available }, note, busy }. */
const extras = { chat: null, agents: [], skills: [], styles: null, note: null, busy: false };
let extrasBox = null;

function ensureExtrasSection() {
  if (extrasBox?.isConnected) return extrasBox;
  const anchor = dom.bgTasks?.closest('.panel-section');
  if (!anchor) return null;
  const section = node('div', 'panel-section');
  const title = node('div', 'panel-title');
  title.appendChild(node('span')).textContent = 'Agents and skills';
  const reload = node('button', 'btn btn-ghost btn-sm');
  reload.type = 'button';
  reload.dataset.key = 'reload';
  reload.textContent = 'Reload';
  reload.title = 'Re-read skills, agents and output styles from disk, so changes made outside the app apply to this chat';
  reload.addEventListener('click', reloadAgentsAndSkills);
  title.appendChild(reload);
  extrasBox = node('div');
  extrasBox.id = 'agents-skills';
  section.append(title, extrasBox);
  anchor.parentNode.insertBefore(section, anchor);
  return extrasBox;
}

function extrasList(heading, items, empty) {
  const wrap = node('div');
  wrap.appendChild(node('div', 'panel-subtitle')).textContent = `${heading} (${items.length})`;
  if (!items.length) wrap.appendChild(node('div', 'panel-empty')).textContent = empty;
  for (const item of items) {
    const row = node('div', 'panel-row');
    const name = node('span', 'value');
    name.textContent = item.name;
    row.title = [item.description, item.model && item.model !== 'inherit' ? `Model: ${item.model}` : ''].filter(Boolean).join('\n');
    row.appendChild(name);
    wrap.appendChild(row);
  }
  return wrap;
}

function renderAgentsAndSkills() {
  const box = ensureExtrasSection();
  if (!box) return;
  const live = Boolean(state.conversationId) && extras.chat === state.conversationId;
  box.innerHTML = '';
  const reload = box.parentNode.querySelector('[data-key="reload"]');
  reload.disabled = !live || extras.busy;
  if (!live) {
    box.appendChild(node('div', 'panel-empty')).textContent = 'Start a chat to see its agents and skills.';
    return;
  }
  box.appendChild(extrasList('Agents', extras.agents, 'No agents.'));
  box.appendChild(extrasList('Skills', extras.skills, 'No skills.'));
  if (extras.styles) {
    const row = node('div', 'panel-row');
    const label = node('span', 'muted small');
    label.textContent = 'Output style';
    const select = node('select', 'panel-select');
    select.dataset.key = 'output-style';
    select.setAttribute('aria-label', 'Output style');
    const names = [...new Set([...(extras.styles.available || []), extras.styles.current].filter(Boolean))];
    for (const name of names) {
      const opt = node('option');
      opt.value = name;
      opt.textContent = name;
      select.appendChild(opt);
    }
    select.value = extras.styles.current || '';
    select.addEventListener('change', () => chooseOutputStyle(select.value));
    row.append(label, select);
    box.appendChild(row);
  }
  if (extras.note) {
    const note = node('div', `connector-note small${extras.note.error ? ' error' : ''}`);
    note.setAttribute('role', 'status');
    note.textContent = extras.note.text;
    box.appendChild(note);
  }
}

async function refreshAgentsAndSkills() {
  const id = state.conversationId;
  if (!id) {
    extras.chat = null;
    return renderAgentsAndSkills();
  }
  const [list, styles] = await Promise.all([bridge.getAgentsAndSkills({ conversationId: id }), bridge.getOutputStyles({ conversationId: id })]);
  if (state.conversationId !== id) return;
  extras.chat = id;
  if (list?.ok) {
    extras.agents = list.agents;
    extras.skills = list.skills;
  }
  if (styles?.ok) extras.styles = { current: styles.current, available: styles.available };
  renderAgentsAndSkills();
}

async function reloadAgentsAndSkills() {
  const id = state.conversationId;
  if (!id || extras.busy) return;
  extras.busy = true;
  extras.note = { text: 'Reloading…' };
  renderAgentsAndSkills();
  const result = await bridge.reloadSkills({ conversationId: id });
  extras.busy = false;
  if (state.conversationId !== id) return;
  extras.note = result?.ok
    ? { text: `Reloaded: ${result.skills.length} skills, ${result.outputStyles.length} output styles. Applies from the next message.` }
    : { error: true, text: `Could not reload: ${result?.error || 'unknown error'}` };
  if (result?.ok && extras.styles) extras.styles.available = result.outputStyles;
  await refreshAgentsAndSkills();
}

/** Change the output style of the running chat; the note says whether and when it applies. */
async function chooseOutputStyle(name) {
  const id = state.conversationId;
  if (!id || !name) return;
  const result = await bridge.setOutputStyle({ conversationId: id, name });
  if (state.conversationId !== id) return;
  if (result?.ok) {
    extras.styles = { ...extras.styles, current: name };
    // Kept with this chat's model and effort, and sent when it starts again.
    state.chatModels[choiceKey()] = { ...state.chatModels[choiceKey()], outputStyle: name };
    bridge.setPrefs({ chatModels: state.chatModels });
    extras.note = { text: `Output style "${name}" applies to this chat from the next message, and is remembered for it.` };
  } else {
    extras.note = { error: true, text: `Not applied to this running chat (${result?.error || 'unknown error'}). Pick it again once the chat is running.` };
  }
  renderAgentsAndSkills();
}

/* ------------------------- background tasks ------------------------- */

/** Stops asked for background commands, by task id: 'stopping' or the error. Their row goes when the task ends. */
const commandStops = new Map();

/**
 * A subagent asked to stop that has left the live list is stopped, even if
 * no report follows. One never listed (a foreground call) settles by its result.
 */
function settleStoppedAgents() {
  const live = new Set(state.bgTasks.map((t) => t.taskId));
  for (const task of state.tasks.values()) {
    const id = task.taskId;
    if (!id || task.status !== 'running') continue;
    if (live.has(id)) task.listed = true;
    else if (task.listed && task.stopping) {
      task.status = 'stopped';
      task.finishedAt = Date.now();
      task.stopping = false;
      settleTaskCard(task.toolId, 'stopped');
      updateNotFinalMarker();
    }
  }
  for (const id of commandStops.keys()) if (!live.has(id)) commandStops.delete(id);
}

/** A small Stop button for a running task's row: Stopping… while asked, and the error after a failure. */
function stopButton({ stopping, error, onStop }) {
  const btn = node('button', 'task-stop');
  btn.type = 'button';
  if (stopping) btn.textContent = 'Stopping…';
  else btn.appendChild(icon('close', { size: 14 }));
  btn.disabled = Boolean(stopping);
  btn.title = error ? `Could not stop it: ${error}` : 'Stop this task; the chat keeps going';
  btn.setAttribute('aria-label', stopping ? 'Stopping' : 'Stop this task');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onStop();
  });
  return btn;
}

function stopErrorLine(error) {
  const line = node('div', 'task-stop-error panel-stop-error');
  line.textContent = `Could not stop it: ${error}`;
  return line;
}

async function stopCommand(taskId) {
  const conversationId = state.conversationId;
  if (!conversationId || commandStops.get(taskId) === 'stopping') return;
  commandStops.set(taskId, 'stopping');
  renderBackgroundTasks();
  const r = await bridge.stopTask({ conversationId, taskId }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
  if (r?.ok) return; // Its row goes when the CLI drops it from the live list.
  commandStops.set(taskId, { error: r?.error || 'Could not stop it.' });
  renderBackgroundTasks();
}

/** Plain names for background task types the CLI reports. */
const TASK_KIND = { local_bash: 'Command', local_agent: 'Subagent', remote_agent: 'Remote subagent', monitor: 'Monitor' };

/**
 * Every subagent this chat started, running ones first, then what each
 * returned; rebuilt from history on open, so compaction does not lose it.
 * Click one to go to its findings. Other background tasks (a long command)
 * are listed after.
 */
function renderBackgroundTasks() {
  settleStoppedAgents();
  dom.bgTasks.innerHTML = '';
  const agents = [...state.tasks.values()];
  const agentToolIds = new Set(agents.map((t) => t.toolId));
  const others = state.bgTasks.filter((t) => !(t.subagentType || /agent/i.test(t.taskType || '')));
  if (!agents.length && !others.length) {
    dom.bgTasks.innerHTML = '<div class="panel-empty">None yet in this chat.</div>';
    return;
  }
  const order = { running: 0, stopped: 1, failed: 1, done: 2 };
  agents.sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2) || b.startedAt - a.startedAt);
  // Running and failed ones stay in view; finished ones fold under one line.
  const done = agents.filter((t) => t.status === 'done');
  const shown = state.showDoneTasks ? agents : agents.filter((t) => t.status !== 'done');
  for (const task of shown) appendSubagentTaskRow(task);
  if (done.length) {
    const toggle = node('button', 'link-btn task-done-toggle');
    toggle.textContent = state.showDoneTasks ? 'Hide finished' : `${done.length} finished`;
    toggle.addEventListener('click', () => {
      state.showDoneTasks = !state.showDoneTasks;
      renderBackgroundTasks();
    });
    dom.bgTasks.appendChild(toggle);
  }
  for (const task of others) if (!agentToolIds.has(task.toolId)) appendCommandTaskRow(task);
}

/** A subagent's row; a running one gets a Stop button beside it. */
function appendSubagentTaskRow(task) {
  const row = node('button', `panel-row task-row ${task.status}`);
  const glyph = node('span', 'glyph');
  glyph.appendChild(icon(task.status === 'running' ? 'refresh' : task.status === 'done' ? 'check' : 'alert', { size: 14 }));
  const value = node('span', 'value');
  value.textContent = task.description || 'Subagent';
  const trail = node('span', 'trail');
  const mins = Math.max(1, Math.round(((task.finishedAt || Date.now()) - task.startedAt) / 60000));
  trail.textContent = task.status === 'running' ? `running${task.live ? ` ${mins}m` : ''}` : task.status;
  row.title = task.status === 'done' ? 'Go to its findings' : task.status === 'running' ? 'Go to it' : 'It returned no findings';
  row.addEventListener('click', () => revealTask(task.toolId));
  row.append(glyph, value, trail);
  if (task.status !== 'running' || !task.live) {
    dom.bgTasks.appendChild(row);
    return;
  }
  // Running: the row and its Stop button side by side (a button cannot hold a button).
  const line = node('div', 'task-line');
  line.append(row, stopButton({ stopping: task.stopping, error: task.stopError, onStop: () => stopSubagent(task.toolId) }));
  dom.bgTasks.appendChild(line);
  if (task.stopError) dom.bgTasks.appendChild(stopErrorLine(task.stopError));
}

/** Any other background task (a long command, a monitor), with Stop when it has a task id. */
function appendCommandTaskRow(task) {
  const row = node('div', 'panel-row');
  const glyph = node('span', 'glyph');
  glyph.appendChild(icon('settings', { size: 14 }));
  const value = node('span', 'value');
  value.textContent = task.description || task.taskType;
  const trail = node('span', 'trail');
  trail.textContent = TASK_KIND[task.taskType] || task.taskType || '';
  row.title = task.taskType || '';
  row.append(glyph, value, trail);
  const stop = commandStops.get(task.taskId);
  if (task.taskId) {
    row.appendChild(stopButton({ stopping: stop === 'stopping', error: stop?.error, onStop: () => stopCommand(task.taskId) }));
  }
  dom.bgTasks.appendChild(row);
  if (stop?.error) dom.bgTasks.appendChild(stopErrorLine(stop.error));
}

/* ---------------------------- output files ---------------------------- */

function addOutput(file) {
  if (state.outputs.includes(file)) return;
  state.outputs.unshift(file);
  renderOutputs();
}

function renderOutputs() {
  dom.outputs.innerHTML = '';
  if (!state.outputs.length) {
    dom.outputs.innerHTML = '<div class="panel-empty">Files Claude writes appear here.</div>';
    return;
  }
  for (const file of state.outputs.slice(0, 40)) {
    const row = node('div', 'panel-row');
    const glyph = node('span', 'glyph');
    glyph.appendChild(icon(/\.(md|txt)$/i.test(file) ? 'edit' : 'copy', { size: 14 }));
    const value = node('span', 'value');
    value.textContent = baseName(file);
    const trail = node('span', 'trail action');
    trail.textContent = 'Reveal';
    trail.addEventListener('click', () => bridge.reveal({ target: file }));
    row.append(glyph, value, trail);
    row.title = tilde(file);
    dom.outputs.appendChild(row);
  }
}

/* ---------------------------- status line ---------------------------- */

function renderStatusLine() {
  dom.slDot.className = `status-dot ${state.busy ? 'busy' : state.conversationId ? 'live' : ''}`;
  dom.slState.textContent = state.busy ? 'Working' : 'Ready';
  const modelText = modelName(state.model, state.models);
  dom.slModel.textContent = modelText || '—';
  // Nothing to compact before a chat exists.
  const hasChat = Boolean(state.conversationId || state.activeSessionId);
  dom.compactBtn.disabled = !hasChat;
  dom.compactBtn.title = hasChat ? '' : 'Start a chat first';
  dom.slCost.textContent = money(state.totalCost);
  dom.envModel.textContent = modelText || '—';
  dom.composerModel.textContent = modelText;
  renderRateLimit();
}

/* ------------------------------- theme ------------------------------- */

const SYSTEM_DARK = window.matchMedia('(prefers-color-scheme: dark)');

/** What the window actually looks like right now, which is what the button toggles. */
const appearance = () => (state.theme === 'system' ? (SYSTEM_DARK.matches ? 'dark' : 'light') : state.theme);

function applyTheme(theme) {
  state.theme = theme;
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  // The button shows what a click does (the click is a two-state toggle).
  const now = appearance();
  const label = now === 'dark' ? 'Switch to light' : 'Switch to dark';
  dom.themeBtn.replaceChildren(icon(now === 'dark' ? 'sun' : 'moon'));
  dom.themeBtn.setAttribute('aria-label', label);
  dom.themeBtn.dataset.baseTitle = label;
  const keys = shortcutLabel('toggle-theme');
  dom.themeBtn.title = `${label}${keys ? ` (${keys})` : ''}`;
}

/*
 * A straight two-state toggle, on what you can see rather than on the stored
 * setting. Cycling system → dark → light meant one of the three clicks changed
 * nothing whenever "system" already resolved to the theme you were looking at,
 * so going from light to dark took two clicks. "Follow system" is still
 * available, from the View menu, where it cannot sit in the click path.
 */
function toggleTheme() {
  setTheme(appearance() === 'dark' ? 'light' : 'dark');
}

function followSystemTheme() {
  setTheme('system');
}

function setTheme(theme) {
  applyTheme(theme);
  bridge.setPrefs({ theme });
}

// Following the system means tracking it live, icon included.
SYSTEM_DARK.addEventListener('change', () => {
  if (state.theme === 'system') applyTheme('system');
});

renderAgentsAndSkills();
