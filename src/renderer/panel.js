'use strict';
/* Info panel, model and effort pickers, status line, spend and theme. */

/* ------------------------------- panel ------------------------------- */

/** Fixed colours per context category, so the bar and list always agree. */
const CTX_COLORS = {
  Messages: '#5b8def',
  'MCP tools': '#d97757',
  'System tools': '#5bb98c',
  'System prompt': '#8d8578',
  Skills: '#8d8578',
  'Memory files': '#8d8578',
  'MCP server instructions': '#8d8578',
  'Since last update': '#9b7fd4',
  'Autocompact buffer': '#4a4740',
  'Free space': '#3a3832',
};
const ctxColor = (row) =>
  CTX_COLORS[row.name] || (row.kind === 'free' ? '#3a3832' : row.kind === 'buffer' ? '#4a4740' : '#7a746c');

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

  // The SDK reports these in camelCase; the snake_case spelling is kept as a
  // fallback in case an older agent-sdk is installed.
  const max = usage.rawMaxTokens ?? usage.raw_max_tokens ?? usage.maxTokens ?? usage.max_tokens ?? 1;
  const total = usage.totalTokens ?? usage.total_tokens ?? 0;
  const pct = typeof usage.percentage === 'number' ? usage.percentage : Math.round((total / max) * 100);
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
  const result = await bridge.getContextUsage({ conversationId: state.conversationId, detail });
  state.contextUsage = result.ok ? result.usage : { error: result.error };
  renderContextUsage();
  renderStatusLine();
  maybeNudgeCompact();
}

/** Share of the auto-compact point at which a chat is offered a compaction. */
const NUDGE_AT = 0.7;

function contextPercent() {
  const usage = state.contextUsage;
  if (!usage || usage.error) return null;
  if (typeof usage.percentage === 'number') return usage.percentage;
  const max = usage.maxTokens ?? usage.max_tokens;
  const total = usage.totalTokens ?? usage.total_tokens;
  return max && typeof total === 'number' ? Math.round((total / max) * 100) : null;
}

/** Tokens in context now, and where auto-compact runs: the window, or the earlier point set here. */
function compactProgress() {
  const usage = state.contextUsage;
  if (!usage || usage.error) return null;
  const max = usage.maxTokens ?? usage.max_tokens;
  const total = usage.totalTokens ?? usage.total_tokens;
  if (!max || typeof total !== 'number') return null;
  return { total, at: state.compactAt ? Math.min(max, state.compactAt) : max };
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
  const card = node('div', 'notice nudge');
  const text = node('span');
  text.textContent = `This chat holds ${formatTokens(p.total)} tokens, and every turn re-sends them. Compact it, or start a new chat for a new task.`;
  const compactNow = node('button', 'btn btn-sm btn-accent');
  compactNow.textContent = 'Compact now';
  compactNow.addEventListener('click', () => {
    card.remove();
    compactChat();
  });
  const fresh = node('button', 'btn btn-sm');
  fresh.textContent = 'New chat';
  fresh.addEventListener('click', () => newChat({ keepFolder: true }));
  card.append(text, compactNow, fresh);
  appendTurn(MAIN_LANE, card);
}

async function compactChat() {
  if (!state.conversationId || state.busy) return;
  const result = await bridge.compact({ conversationId: state.conversationId });
  if (result.ok) {
    setBusy(true);
    addNotice('Compacting session…');
  }
}

/* ------------------------- model and effort ------------------------- */

function renderModelPicker() {
  const select = dom.modelSelect;
  const current = state.chosenModel || '';
  select.innerHTML = '';
  const def = node('option');
  def.value = '';
  def.textContent = 'Default model';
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
    const real = m.resolved && m.resolved !== m.value && !m.label.includes(m.resolved) ? m.resolved : '';
    opt.textContent = real ? `${m.label} · ${real}` : m.label;
    opt.title = [m.description, real].filter(Boolean).join('\n');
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
  const current = state.activeProfileId || state.profileId;
  // Each provider has its own list; reload after a switch instead of showing the last one's.
  if (!state.conversationId || (state.models.length && state.modelsFor === current)) return;
  const result = await bridge.listModels({ conversationId: state.conversationId });
  if (result.ok && result.models.length) {
    state.modelsFor = state.activeProfileId || state.profileId;
    state.models = result.models;
    renderModelPicker();
  }
}

/** Put this chat's own model and effort in the pickers, or the defaults for one never set. */
function useChatModel() {
  const saved = state.activeSessionId ? state.chatModels[offKey()] : null;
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
  state.chatModels[choiceKey()] = { model: state.chosenModel, effort: state.effort };
  bridge.setPrefs({ model: state.chosenModel, effort: state.effort, chatModels: state.chatModels });
  if (state.conversationId) {
    await bridge.setModel({
      conversationId: state.conversationId,
      ...(model !== undefined ? { model: state.chosenModel } : {}),
      ...(effort !== undefined ? { effort: state.effort } : {}),
    });
  }
}

const STATUS_CLASS = (status) => {
  const s = String(status || '').toLowerCase();
  if (s.includes('connect') && !s.includes('need')) return 'connected';
  if (s.includes('fail') || s.includes('error')) return 'failed';
  // "needs authentication" is actionable, not merely in progress.
  if (s.includes('auth')) return 'needs-auth';
  if (s.includes('pend') || s.includes('need')) return 'pending';
  return '';
};

/**
 * Connectors a chat has switched off, by chat key; `new` holds the set new
 * chats start with. Every connector loaded is tool definitions in the context
 * of every turn, so a chat that needs two of fifteen should load two.
 */
const offKey = () => (state.activeSessionId ? `${state.activeProfileId || state.profileId}:${state.activeSessionId}` : 'new');
// A chat with no session id yet keeps its choices under `pending`, moved to
// its real key at init, so they never overwrite the default for new chats.
const choiceKey = () => (offKey() === 'new' ? 'pending' : offKey());
const offSet = (key = choiceKey()) => new Set(state.mcpOff[key] || state.mcpOff.new || []);

async function setConnector(name, enabled) {
  const key = choiceKey();
  const off = offSet(key);
  if (enabled) off.delete(name);
  else off.add(name);
  state.mcpOff[key] = [...off];
  bridge.setPrefs({ mcpOff: state.mcpOff });
  if (state.conversationId) await bridge.toggleMcp({ conversationId: state.conversationId, name, enabled });
  renderConnectors();
  refreshConnectors();
}

function renderConnectors() {
  dom.connectors.innerHTML = '';
  if (!state.connectors.length) {
    dom.connectors.innerHTML = '<div class="panel-empty">Start a chat to see connectors.</div>';
    return;
  }
  const off = offSet();
  for (const server of state.connectors) {
    const row = node('div', 'panel-row');
    const glyph = node('span', 'glyph');
    glyph.textContent = (server.name || '?').slice(0, 1).toUpperCase();
    const value = node('span', 'value');
    value.textContent = server.name;
    const disabled = off.has(server.name);
    const chip = node('span', `status-chip ${disabled ? '' : STATUS_CLASS(server.status)}`);
    chip.textContent = disabled ? 'off' : server.status || 'unknown';
    const sw = node('button', `switch switch-sm${disabled ? '' : ' on'}`);
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(!disabled));
    sw.setAttribute('aria-label', `${server.name} on in this chat`);
    sw.title = 'On or off for this chat. Switching mid-chat re-sends the tool list uncached once.';
    sw.addEventListener('click', () => setConnector(server.name, disabled));
    row.append(glyph, value, chip, sw);
    row.classList.toggle('dim', disabled);
    row.title = server.source ? `${server.name} (${server.source})` : server.name;
    dom.connectors.appendChild(row);
  }
  const foot = node('div', 'connector-foot');
  const remember = node('button', 'link-btn');
  remember.textContent = 'Use these for new chats';
  remember.title = 'New chats start with the same connectors switched off as this one';
  remember.addEventListener('click', () => {
    state.mcpOff.new = [...off];
    bridge.setPrefs({ mcpOff: state.mcpOff });
    remember.textContent = 'Saved for new chats';
  });
  const count = node('span', 'muted small');
  count.textContent = `${state.connectors.length - off.size} of ${state.connectors.length} on`;
  foot.append(count, remember);
  dom.connectors.appendChild(foot);
}

async function refreshConnectors() {
  if (!state.conversationId && !(await ensureConversation())) return;
  const result = await bridge.getMcpStatus({ conversationId: state.conversationId });
  if (!result.ok || !Array.isArray(result.servers) || !result.servers.length) return;
  state.connectors = result.servers.map((s) =>
    typeof s === 'string' ? { name: s, status: 'unknown' } : { name: s.name, status: s.status, source: s.source },
  );
  renderConnectors();
}

/**
 * Every subagent this chat started, running ones first, then what each
 * returned; rebuilt from history on open, so compaction does not lose it.
 * Click one to go to its findings. Other background tasks (a long command)
 * are listed after.
 */
function renderBackgroundTasks() {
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
  for (const task of shown) {
    const row = node('button', `panel-row task-row ${task.status}`);
    const glyph = node('span', 'glyph');
    glyph.textContent = task.status === 'running' ? '◌' : task.status === 'done' ? '✓' : '!';
    const value = node('span', 'value');
    value.textContent = task.description || 'Subagent';
    const trail = node('span', 'trail');
    const mins = Math.max(1, Math.round(((task.finishedAt || Date.now()) - task.startedAt) / 60000));
    trail.textContent = task.status === 'running' ? `running${task.live ? ` ${mins}m` : ''}` : task.status;
    row.title = task.status === 'done' ? 'Go to its findings' : task.status === 'running' ? 'Go to it' : 'It returned no findings';
    row.addEventListener('click', () => revealTask(task.toolId));
    row.append(glyph, value, trail);
    dom.bgTasks.appendChild(row);
  }
  if (done.length) {
    const toggle = node('button', 'link-btn task-done-toggle');
    toggle.textContent = state.showDoneTasks ? 'Hide finished' : `${done.length} finished`;
    toggle.addEventListener('click', () => {
      state.showDoneTasks = !state.showDoneTasks;
      renderBackgroundTasks();
    });
    dom.bgTasks.appendChild(toggle);
  }
  for (const task of others) {
    if (agentToolIds.has(task.toolId)) continue;
    const row = node('div', 'panel-row');
    const glyph = node('span', 'glyph');
    glyph.textContent = '◇';
    const value = node('span', 'value');
    value.textContent = task.description || task.taskType;
    const trail = node('span', 'trail');
    trail.textContent = task.subagentType || task.taskType || '';
    row.append(glyph, value, trail);
    dom.bgTasks.appendChild(row);
  }
}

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
    glyph.textContent = /\.(md|txt)$/i.test(file) ? '▤' : '◇';
    const value = node('span', 'value');
    value.textContent = baseName(file);
    const trail = node('span', 'trail action');
    trail.textContent = 'reveal';
    trail.addEventListener('click', () => bridge.reveal({ target: file }));
    row.append(glyph, value, trail);
    row.title = tilde(file);
    dom.outputs.appendChild(row);
  }
}

/* ---------------------------- status line ---------------------------- */

/* ------------------------------- spend ------------------------------- */

const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Add one turn's cost and tokens to today's total; keep 60 days. */
/**
 * Record a charge for today, and for the open chat when it is a chat turn.
 * meta: { kind, model, chatKey, title, view } — `view` is a parked chat's
 * saved state, so a background chat's turns count towards its own total.
 */
function recordSpend(usd, usage, meta = {}) {
  if (!(usd > 0)) return;
  // A chat turn is in Claude Code's own cost records, which the days are
  // built from; only this run's part is kept here, until those records have it.
  if ((meta.kind || 'chat') === 'chat') {
    const holder = meta.view || state;
    holder.chatSpend = Spend.addToDay(holder.chatSpend, usd, usage, meta);
    return;
  }
  const today = dayKey();
  state.spend[today] = Spend.addToDay(state.spend[today], usd, usage, meta);
  const cutoff = dayKey(new Date(Date.now() - 60 * 86400000));
  for (const key of Object.keys(state.spend)) if (key < cutoff) delete state.spend[key];
  bridge.setPrefs({ spend: state.spend });
}

const money = (usd) => (usd >= 100 ? `$${usd.toFixed(0)}` : usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`);

const KIND_LABELS = { earlier: 'Not broken down (recorded earlier)', chat: 'Chats', review: 'Diff reviews', title: 'Chat titles', search: 'Search ranking', summary: 'Chat summaries', topic: 'New-task checks' };
const TOKEN_LABELS = [
  ['output', 'Output (what Claude writes)'],
  ['cacheWrite', 'Cache writes (new context)'],
  ['cacheRead', 'Cache reads (context re-read)'],
  ['input', 'Uncached input'],
  ['earlier', 'Not broken down (recorded earlier)'],
];

/** The breakdown under a spend row: by token type, by source, top chats, by model. */
function spendDetail(data, { chats = true } = {}) {
  const box = node('div', 'spend-detail');
  const section = (title, rows) => {
    const shown = rows.filter(([, usd]) => usd >= 0.0005).sort((a, b) => b[1] - a[1]);
    if (!shown.length) return;
    const h = node('div', 'spend-detail-title');
    h.textContent = title;
    box.appendChild(h);
    for (const [label, usd, extra, onClick] of shown) {
      const row = node(onClick ? 'button' : 'div', 'spend-detail-row');
      const name = node('span', 'spend-label');
      name.textContent = label;
      const value = node('span', 'spend-value');
      value.textContent = `${money(usd)}${data.usd ? ` · ${Math.round((usd / data.usd) * 100)}%` : ''}`;
      if (extra) row.title = extra;
      if (onClick) row.addEventListener('click', onClick);
      row.append(name, value);
      box.appendChild(row);
    }
  };
  section('By token type (estimated split)', TOKEN_LABELS.map(([k, label]) => [label, data.split?.[k] || 0, `${(data.tok?.[k] || 0).toLocaleString()} tokens`]));
  section('By source', Object.entries(data.kinds || {}).map(([k, usd]) => [KIND_LABELS[k] || k, usd]));
  if (chats) {
    section('Top chats', Object.entries(data.chats || {}).slice(0).sort((a, b) => b[1].usd - a[1].usd).slice(0, 5).map(([key, c]) => [
      c.title || 'Untitled', c.usd, 'Open this chat', () => {
        const session = state.sessionsByKey.get(key);
        if (session) openSession(session);
      },
    ]));
  }
  section('By model', Object.entries(data.models || {}).map(([m, usd]) => [m, usd]));
  if (!box.childElementCount) {
    const empty = node('div', 'muted small');
    empty.textContent = 'No breakdown recorded yet.';
    box.appendChild(empty);
  }
  return box;
}

/** This chat, today, 7 and 30 days; click a row for its breakdown; a bar per day for the last week. */
const titleOf = (key) => state.sessionsByKey.get(key)?.title || 'Untitled';

/**
 * One day's spend: Claude Code's cost records for every chat, the app's own
 * helper jobs, and for today what open chats spent that is not in the
 * records yet (Claude Code writes them when a chat's process ends).
 */
function spendOn(date) {
  const key = dayKey(date);
  const live = key === dayKey()
    ? [state.chatSpend, ...[...state.views.values()].map((v) => v.saved.chatSpend)]
    : [];
  return Spend.mergeDays([Spend.fromRecords(state.history[key], titleOf), Spend.helpersOnly(state.spend[key]), ...live]);
}

/** Load spend history from Claude Code's records; cheap after the first time. */
let historyTimer = null;
function loadSpendHistory({ soon = false } = {}) {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(async () => {
    const r = await bridge.spendHistory();
    if (r.ok) {
      state.history = r.days || {};
      renderSpend();
    }
  }, soon ? 5000 : 0);
}

/** What the open chat cost before this run, from its own records. */
async function loadChatCost(profileId, sessionId) {
  state.chatBase = null;
  const r = await bridge.chatCost({ profileId, sessionId });
  if (r.ok && r.cost && state.activeSessionId === sessionId) {
    state.chatBase = Spend.fromRecords(r.cost);
    renderSpend();
  }
}

function renderSpend() {
  dom.spend.innerHTML = '';
  const range = (n) => Spend.mergeDays(Array.from({ length: n }, (_, i) => spendOn(new Date(Date.now() - i * 86400000))));
  const chat = Spend.mergeDays([state.chatBase, state.chatSpend]);
  chat.usd = Math.max(chat.usd, state.totalCost || 0);
  const rows = [
    ['This chat', chat, { chats: false }],
    ['Today', range(1)],
    ['Last 7 days', range(7)],
    ['Last 30 days', range(30)],
  ];
  for (const [label, data, opts] of rows) {
    const open = state.spendOpen === label;
    const row = node('button', `spend-row${open ? ' open' : ''}`);
    const name = node('span', 'spend-label');
    name.textContent = label;
    const value = node('span', 'spend-value');
    value.textContent = money(data.usd || 0);
    row.title = `${data.turns ? `${data.turns} charge${data.turns === 1 ? '' : 's'}. ` : ''}Click for the breakdown`;
    row.addEventListener('click', () => {
      state.spendOpen = open ? null : label;
      renderSpend();
    });
    row.append(name, value);
    dom.spend.appendChild(row);
    if (open) dom.spend.appendChild(spendDetail(data, opts));
  }

  const week = [];
  for (let i = 6; i >= 0; i -= 1) {
    const date = new Date(Date.now() - i * 86400000);
    week.push({ date, usd: spendOn(date).usd });
  }
  const top = Math.max(...week.map((d) => d.usd));
  if (top > 0) {
    const bars = node('div', 'spend-bars');
    for (const day of week) {
      const col = node('div', 'spend-col');
      const bar = node('span', 'spend-bar');
      bar.style.height = `${Math.max(2, Math.round((day.usd / top) * 100))}%`;
      col.title = `${day.date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}: ${money(day.usd)}`;
      const lab = node('span', 'spend-day');
      lab.textContent = day.date.toLocaleDateString(undefined, { weekday: 'narrow' });
      col.append(bar, lab);
      bars.appendChild(col);
    }
    dom.spend.appendChild(bars);
  }
}

function renderStatusLine() {
  dom.slDot.className = `status-dot ${state.busy ? 'busy' : state.conversationId ? 'live' : ''}`;
  dom.slState.textContent = state.busy ? 'working' : state.conversationId ? 'ready' : 'idle';
  dom.slModel.textContent = state.model || '—';
  dom.slTools.textContent = state.toolCount == null ? '—' : String(state.toolCount);
  dom.slCost.textContent = `$${state.totalCost.toFixed(4)}`;
  dom.envModel.textContent = state.model || '—';
  dom.composerModel.textContent = state.model || '';
}

/* ------------------------------- theme ------------------------------- */

/** Disclosure chevron; CSS rotates it rather than swapping the glyph. */
const CARET_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor"' +
  ' stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9 5.5 15.5 12 9 18.5"/></svg>';

const SYSTEM_DARK = window.matchMedia('(prefers-color-scheme: dark)');

/** What the window actually looks like right now, which is what the button toggles. */
const appearance = () => (state.theme === 'system' ? (SYSTEM_DARK.matches ? 'dark' : 'light') : state.theme);
/*
 * Line-art theme icons rather than typographic glyphs: a crescent for dark, a
 * rayed sun for light, and a half-filled disc for "follow system". They are
 * inline SVG stroked in `currentColor`, so each one tracks the theme it is
 * sitting in instead of needing a second set of assets.
 */
const THEME_ART = {
  dark: '<path d="M20.4 14.3A8.6 8.6 0 0 1 9.7 3.6a8.6 8.6 0 1 0 10.7 10.7z"/>',
  light:
    '<circle cx="12" cy="12" r="4.1"/>' +
    '<path d="M12 2.9v2M12 19.1v2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M2.9 12h2M19.1 12h2M5.6 18.4 7 17M17 7l1.4-1.4"/>',
  system:
    '<circle cx="12" cy="12" r="8.4"/>' +
    '<path d="M12 3.6a8.4 8.4 0 0 0 0 16.8z" fill="currentColor" stroke="none"/>',
};

function themeIcon(theme) {
  return (
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"' +
    ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    THEME_ART[theme] +
    '</svg>'
  );
}

function applyTheme(theme) {
  state.theme = theme;
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  dom.themeBtn.innerHTML = themeIcon(theme);
  const now = appearance();
  dom.themeBtn.title =
    `${theme === 'system' ? `Following system (${now})` : `Theme: ${theme}`}` +
    ` · click for ${now === 'dark' ? 'light' : 'dark'}${shortcutLabel('toggle-theme') ? ` (${shortcutLabel('toggle-theme')})` : ''}`;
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
