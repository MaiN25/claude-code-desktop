'use strict';
/* Info panel, model and effort pickers, status line, spend and theme. */

/* ------------------------------- panel ------------------------------- */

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
  const result = await bridge.getContextUsage({ conversationId: state.conversationId, detail });
  state.contextUsage = result.ok ? result.usage : { error: result.error };
  renderContextUsage();
  renderStatusLine();
  maybeNudgeCompact();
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
    { label: 'Compact now', accent: true, run: () => compactChat() },
    // Kept: the card goes with this chat, which may carry on in the background.
    { label: 'New chat', keep: true, run: () => newChat({ keepFolder: true }) },
  ]);
}

/** Compact the open chat; `instructions` (from `/compact <text>`) steer the summary. */
async function compactChat(instructions) {
  if (!state.conversationId || state.busy) return;
  const text = typeof instructions === 'string' ? instructions.trim() : '';
  const result = await bridge.compact({ conversationId: state.conversationId, ...(text ? { instructions: text } : {}) });
  // The 'compact' events draw the progress card (handleCompactEvent).
  if (result.ok) setBusy(true);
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
  const current = currentProfileId();
  // Each provider has its own list; reload after a switch instead of showing the last one's.
  if (!state.conversationId || (state.models.length && state.modelsFor === current)) return;
  const result = await bridge.listModels({ conversationId: state.conversationId });
  if (result.ok && result.models.length) {
    state.modelsFor = currentProfileId();
    state.models = result.models;
    renderModelPicker();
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

/*
 * Connectors a chat has switched off, by chat key; `new` holds the set new
 * chats start with. Every connector loaded is tool definitions in the context
 * of every turn, so a chat that needs two of fifteen should load two.
 *
 * A chat with no session id yet keeps its choices under `pending`, moved to
 * its real key at init, so they never overwrite the default for new chats.
 */
const choiceKey = () => (chatKey() === 'new' ? 'pending' : chatKey());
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

/*
 * Connector views: the panel list and, when open, the Connectors sheet. Both
 * draw from state.connectors, so any change re-renders both, and the popover
 * of whichever row is open.
 */
let connectorSheet = null; // { list, refreshBtn, loading }
let connectorsBusy = false;
let connectorNote = null; // { conversationId, text, error }: the last Refresh outcome
let connectorPop = null; // { el, name, list, anchor, busy, result, listeners }

const FAILING = new Set(['failed', 'needs-auth']);
const REFRESH_TITLE = 'Reconnect failed connectors and check them again';
const asConnector = (s) => (typeof s === 'string' ? { name: s, status: 'unknown' } : { ...s });

function renderConnectors() {
  dom.mcpRefresh.title = REFRESH_TITLE;
  dom.mcpRefresh.setAttribute('aria-label', 'Refresh connectors');
  renderConnectorList(dom.connectors, 'Start a chat to see connectors.');
  if (connectorSheet && !connectorSheet.list.isConnected) connectorSheet = null;
  if (connectorSheet) {
    renderConnectorList(connectorSheet.list, connectorSheet.loading ? 'Checking connectors…' : 'No connectors in this chat.');
  }
  setConnectorsBusy(connectorsBusy);
  if (connectorPop) fillConnectorPopover();
}

function renderConnectorList(box, empty) {
  box.innerHTML = '';
  if (!state.connectors.length) {
    box.appendChild(node('div', 'panel-empty')).textContent = empty;
    appendConnectorNote(box);
    return;
  }
  const off = offSet();
  for (const server of state.connectors) box.appendChild(connectorRow(server, off.has(server.name), box));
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
  box.appendChild(foot);
  appendConnectorNote(box);
}

function connectorRow(server, disabled, box) {
  const row = node('div', 'panel-row connector-row');
  const glyph = node('span', 'glyph');
  glyph.textContent = (server.name || '?').slice(0, 1).toUpperCase();
  // The name is a button: it opens the details popover, by mouse or keyboard.
  const name = node('button', 'value connector-name');
  name.type = 'button';
  name.textContent = server.name;
  name.title = `Details and reconnect${server.source ? ` (${server.source})` : ''}`;
  name.setAttribute('aria-haspopup', 'dialog');
  const open = connectorPop?.name === server.name && connectorPop.list === box;
  name.setAttribute('aria-expanded', String(open));
  if (open) connectorPop.anchor = name;
  name.addEventListener('click', () => toggleConnectorPopover(name, box, server.name));
  row.append(glyph, name, connectorChip(server, disabled), connectorSwitch(server.name, disabled));
  row.classList.toggle('dim', disabled);
  return row;
}

function connectorChip(server, disabled) {
  const chip = node('span', `status-chip ${disabled ? '' : STATUS_CLASS(server.status)}`);
  chip.textContent = disabled ? 'off' : server.status || 'unknown';
  return chip;
}

function connectorSwitch(name, disabled) {
  const sw = node('button', `switch switch-sm${disabled ? '' : ' on'}`);
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', String(!disabled));
  sw.setAttribute('aria-label', `${name} on in this chat`);
  sw.title = 'On or off for this chat. Switching mid-chat re-sends the tool list uncached once.';
  sw.addEventListener('click', () => setConnector(name, disabled));
  return sw;
}

function appendConnectorNote(box) {
  const note = connectorNote;
  if (!note || note.conversationId !== state.conversationId) return;
  const line = node('div', `connector-note small${note.error ? ' error' : ''}`);
  line.setAttribute('role', 'status');
  line.textContent = note.text;
  box.appendChild(line);
}

function noteConnectors(text, error = false) {
  connectorNote = { conversationId: state.conversationId, text, error };
  renderConnectors();
  // The sheet's line sits under a long list: bring it into view, or Refresh seems to do nothing.
  connectorSheet?.list.querySelector('.connector-note')?.scrollIntoView({ block: 'nearest' });
}

/** Disable every Refresh button and spin its ↻ while a refresh runs. */
function setConnectorsBusy(on) {
  connectorsBusy = on;
  for (const btn of [dom.mcpRefresh, connectorSheet?.refreshBtn]) {
    if (!btn) continue;
    if (!btn.querySelector('.spin-glyph')) btn.innerHTML = '<span class="spin-glyph" aria-hidden="true">↻</span>';
    btn.disabled = on;
    btn.classList.toggle('spinning', on);
    btn.setAttribute('aria-busy', String(on));
  }
}

/**
 * Read live states into state.connectors, keeping every field the main
 * process sends. A read that comes back after the open chat changed is
 * dropped (`stale`). `keepOnEmpty` keeps the list when none come back, which
 * happens while a chat is still starting.
 */
async function readConnectorStatus(conversationId, { keepOnEmpty = false } = {}) {
  const result = await bridge.getMcpStatus({ conversationId });
  if (conversationId !== state.conversationId) return { ok: false, stale: true };
  if (!result?.ok || !Array.isArray(result.servers)) {
    return { ok: false, error: result?.error || 'Could not read connector status.' };
  }
  if (result.servers.length || !keepOnEmpty) state.connectors = result.servers.map(asConnector);
  return { ok: true, empty: !result.servers.length };
}

/**
 * Re-read connector states quietly: chat.js calls this after opening a chat,
 * and setConnector after a switch. The panel's ↻ is wired to it in boot.js,
 * which passes the click event; a click means the person asked for a
 * refresh, so it reconnects what failed (`reconnectConnectors`).
 */
async function refreshConnectors(opts) {
  if (opts instanceof Event || opts?.reconnect) return reconnectConnectors();
  if (!state.conversationId && !(await ensureConversation())) return;
  const read = await readConnectorStatus(state.conversationId, { keepOnEmpty: true });
  if (read.ok && !read.empty) renderConnectors();
}

/**
 * Refresh as the person asked for it: reconnect, one at a time, each
 * connector that is switched on and failed or needs sign-in, read the states
 * again, and say in one line under the list how it went.
 */
async function reconnectConnectors() {
  if (connectorsBusy) return;
  setConnectorsBusy(true);
  try {
    if (!state.conversationId && !(await ensureConversation())) {
      return noteConnectors('Could not start this chat, so its connectors could not be checked.', true);
    }
    const conversationId = state.conversationId;
    const before = await readConnectorStatus(conversationId);
    if (before.stale) return;
    if (!before.ok) return noteConnectors(`Could not check connectors: ${before.error}`, true);
    const off = offSet();
    const tried = state.connectors
      .filter((s) => !off.has(s.name) && FAILING.has(STATUS_CLASS(s.status)))
      .map((s) => s.name);
    if (tried.length) renderConnectors();
    const errors = new Map();
    for (const name of tried) {
      const result = await bridge.reconnectMcp({ conversationId, name });
      if (conversationId !== state.conversationId) return;
      if (!result?.ok) errors.set(name, result?.error || 'Could not reconnect.');
    }
    const after = tried.length ? await readConnectorStatus(conversationId) : before;
    if (after.stale) return;
    if (!after.ok) return noteConnectors(`Reconnected, but could not check connectors again: ${after.error}`, true);
    const outcome = connectorOutcome(tried, errors);
    noteConnectors(outcome.text, outcome.error);
  } finally {
    setConnectorsBusy(false);
  }
}

/** One line: "2 reconnected · 1 still failing: jira (needs sign-in)", or "All connectors are up". */
function connectorOutcome(tried, errors = new Map()) {
  if (!state.connectors.length) return { text: 'No connectors in this chat.' };
  const off = offSet();
  const on = state.connectors.filter((s) => !off.has(s.name));
  if (!on.length) return { text: 'All connectors are switched off in this chat.' };
  const kindOf = (name) => STATUS_CLASS(state.connectors.find((s) => s.name === name)?.status);
  const back = tried.filter((name) => kindOf(name) === 'connected').length;
  const failing = on.filter((s) => FAILING.has(STATUS_CLASS(s.status)));
  const starting = on.filter((s) => STATUS_CLASS(s.status) === 'pending').length;
  const parts = back ? [`${back} reconnected`] : [];
  if (failing.length) {
    const why = (s) => (STATUS_CLASS(s.status) === 'needs-auth' ? 'needs sign-in' : errors.has(s.name) ? 'could not reconnect' : 'failed');
    const names = failing.slice(0, 3).map((s) => `${s.name} (${why(s)})`);
    if (failing.length > 3) names.push(`${failing.length - 3} more`);
    parts.push(`${failing.length} still failing: ${names.join(', ')}`);
  }
  if (starting) parts.push(`${starting} still starting`);
  if (!failing.length && !starting) parts.push(back ? 'all connectors are up' : 'All connectors are up');
  return { text: parts.join(' · '), error: failing.length > 0 };
}

/* ----------------------------- connector popover ----------------------------- */

function toggleConnectorPopover(anchor, list, name) {
  if (connectorPop?.name === name && connectorPop.list === list) return closeConnectorPopover();
  openConnectorPopover(anchor, list, name);
}

/**
 * Details of one connector, anchored to its row: status, error, where it is
 * defined, server, tools, type and address, with Reconnect and the switch.
 * Escape, a click outside, or scrolling what holds the row closes it.
 */
function openConnectorPopover(anchor, list, name) {
  closeConnectorPopover();
  const el = node('div', 'connector-pop');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', `${name} connector`);
  el.tabIndex = -1;
  const pop = { el, name, list, anchor, busy: false, result: null };
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    // Taken before an open sheet hears it, so Escape closes only the popover.
    e.preventDefault();
    e.stopPropagation();
    closeConnectorPopover(true);
  };
  const onDown = (e) => {
    if (!el.contains(e.target) && !pop.anchor.contains(e.target)) closeConnectorPopover();
  };
  // Only a scroll that moves the row: a streaming transcript scrolls all the time.
  const onScroll = (e) => {
    if (e.target === document || (e.target instanceof Node && e.target.contains(pop.anchor))) closeConnectorPopover();
  };
  const onResize = () => closeConnectorPopover();
  pop.listeners = [
    [document, 'keydown', onKey, true],
    [document, 'mousedown', onDown, true],
    [window, 'scroll', onScroll, true],
    [window, 'resize', onResize, false],
  ];
  for (const [target, type, fn, capture] of pop.listeners) target.addEventListener(type, fn, capture);
  // Tabbing out of it closes it too.
  el.addEventListener('focusout', (e) => {
    const to = e.relatedTarget;
    if (to && !el.contains(to) && to !== pop.anchor) closeConnectorPopover();
  });
  connectorPop = pop;
  document.body.appendChild(el);
  anchor.setAttribute('aria-expanded', 'true');
  fillConnectorPopover();
  const reconnect = el.querySelector('[data-key="reconnect"]');
  (reconnect && !reconnect.disabled ? reconnect : el.querySelector('[data-key="switch"]') || el).focus();
}

function closeConnectorPopover(restoreFocus = false) {
  const pop = connectorPop;
  if (!pop) return;
  connectorPop = null;
  for (const [target, type, fn, capture] of pop.listeners) target.removeEventListener(type, fn, capture);
  pop.el.remove();
  if (pop.anchor.isConnected) {
    pop.anchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus) pop.anchor.focus();
  }
}

function placeConnectorPopover() {
  const { el, anchor } = connectorPop;
  if (!anchor.isConnected) return;
  const row = anchor.closest('.panel-row') || anchor;
  const r = row.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8));
  let top = r.bottom + 4;
  if (top + el.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - el.offsetHeight - 4);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function fillConnectorPopover() {
  const pop = connectorPop;
  if (!pop) return;
  const server = state.connectors.find((s) => s.name === pop.name);
  if (!server) return closeConnectorPopover();
  const focused = pop.el.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const disabled = offSet().has(server.name);
  pop.el.innerHTML = '';

  const head = node('div', 'connector-pop-head');
  const title = node('strong');
  title.textContent = server.name;
  head.append(title, connectorChip(server, disabled));
  pop.el.append(head);

  if (server.error) {
    const error = node('div', 'connector-pop-error');
    error.textContent = server.error;
    pop.el.append(error);
  }
  if (!disabled && STATUS_CLASS(server.status) === 'needs-auth') {
    pop.el.append(
      node(
        'div',
        'connector-pop-hint',
        'Needs sign-in. Reconnect tries again; if it still needs sign-in, run <code>claude</code> in a terminal, type <code>/mcp</code> and sign in there.',
      ),
    );
  }

  const facts = node('dl', 'connector-pop-facts');
  const fact = (label, ...values) => {
    const value = [...new Set(values.filter((v) => v !== null && v !== undefined && v !== ''))].join(' · ');
    if (!value) return;
    const dt = node('dt');
    dt.textContent = label;
    const dd = node('dd');
    dd.textContent = value;
    facts.append(dt, dd);
  };
  fact('Defined in', server.source, server.scope);
  fact('Server', [server.serverName, server.version].filter(Boolean).join(' '));
  fact('Tools', server.toolCount);
  fact('Type', server.type, server.address);
  if (facts.children.length) pop.el.append(facts);

  if (pop.result) {
    const line = node('div', `connector-note small${pop.result.error ? ' error' : ''}`);
    line.setAttribute('role', 'status');
    line.textContent = pop.result.text;
    pop.el.append(line);
  }

  const actions = node('div', 'connector-pop-actions');
  const reconnect = node('button', `btn btn-sm${pop.busy ? ' spinning' : ''}`);
  reconnect.type = 'button';
  reconnect.dataset.key = 'reconnect';
  reconnect.innerHTML = '<span class="spin-glyph" aria-hidden="true">↻</span> Reconnect';
  reconnect.disabled = pop.busy || disabled;
  reconnect.setAttribute('aria-busy', String(pop.busy));
  if (disabled) reconnect.title = 'Switch it on first';
  reconnect.addEventListener('click', () => reconnectConnector(server.name));
  const toggle = node('label', 'connector-pop-toggle muted small');
  const sw = connectorSwitch(server.name, disabled);
  sw.dataset.key = 'switch';
  toggle.append(document.createTextNode('On in this chat'), sw);
  actions.append(reconnect, toggle);
  pop.el.append(actions);

  if (focused) {
    const again = pop.el.querySelector(`[data-key="${focused}"]`);
    (again && !again.disabled ? again : pop.el).focus();
  }
  placeConnectorPopover();
}

/** The popover's Reconnect: one connector, then its status read again. */
async function reconnectConnector(name) {
  const pop = connectorPop;
  if (!pop || pop.busy) return;
  pop.busy = true;
  pop.result = null;
  fillConnectorPopover();
  let result = null;
  try {
    if (!state.conversationId && !(await ensureConversation())) {
      result = { error: true, text: 'Could not start this chat to reconnect.' };
    } else {
      const conversationId = state.conversationId;
      const reply = await bridge.reconnectMcp({ conversationId, name });
      const read = await readConnectorStatus(conversationId);
      if (read.stale) return;
      const now = state.connectors.find((s) => s.name === name);
      const kind = STATUS_CLASS(now?.status);
      if (!reply?.ok) result = { error: true, text: `Could not reconnect: ${reply?.error || 'unknown error'}` };
      else if (!read.ok) result = { error: true, text: `Reconnected, but could not read its status: ${read.error}` };
      else if (kind === 'connected') result = { text: now.toolCount != null ? `Connected, ${now.toolCount} tools.` : 'Connected.' };
      else if (kind === 'needs-auth') result = { error: true, text: 'Still needs sign-in.' };
      else if (kind === 'failed') result = { error: true, text: 'Still failing.' };
      else result = { text: `Status now: ${now?.status || 'unknown'}.` };
    }
  } finally {
    pop.busy = false;
    pop.result = result;
    renderConnectors();
  }
}

/**
 * Every connector of the open chat in a sheet, with the same rows, popover
 * and Refresh as the panel. Attaches the chat first if it is not yet.
 * For the /mcp command.
 */
async function openConnectorsSheet() {
  if (connectorSheet?.list.isConnected) return connectorSheet.refreshBtn.focus();
  const { sheet, sub } = openSheet({
    title: 'Connectors',
    className: 'connectors-sheet',
    onClose: () => {
      connectorSheet = null;
      closeConnectorPopover();
    },
  });
  sub.textContent = 'MCP servers this chat can use. Each one switched on adds its tools to every turn. Click a name for details.';
  const bar = node('div', 'connectors-sheet-bar');
  const refreshBtn = node('button', 'btn btn-sm');
  refreshBtn.type = 'button';
  refreshBtn.innerHTML = '<span class="spin-glyph" aria-hidden="true">↻</span> Refresh';
  refreshBtn.title = REFRESH_TITLE;
  refreshBtn.addEventListener('click', () => reconnectConnectors());
  bar.append(refreshBtn);
  const list = node('div', 'connectors-sheet-list');
  sheet.append(bar, list);
  connectorSheet = { list, refreshBtn, loading: true };
  renderConnectors();
  refreshBtn.focus();
  try {
    if (state.conversationId || (await ensureConversation())) await refreshConnectors();
    else noteConnectors('Could not start this chat, so its connectors could not be listed.', true);
  } finally {
    if (connectorSheet?.list === list) {
      connectorSheet.loading = false;
      renderConnectors();
    }
  }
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

/* ------------------------------- spend ------------------------------- */

/**
 * Record a charge: a chat turn on its chat, anything else on today (60 days
 * are kept). meta: { kind, model, chatKey, title, view } — `view` is a parked chat's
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

/**
 * Count a finished turn's cost. Claude Code reports the chat's running total,
 * so the turn's share is the rise since the last report. `holder` is the
 * chat's state, on screen or parked; a parked chat's turn is counted when it
 * arrives and not again when replayed. Returns the share, or null without a cost.
 */
function applyTurnCost(holder, event, title) {
  if (typeof event.costUsd !== 'number') return null;
  const turnCost = Math.max(0, event.costUsd - (holder.lastCost || 0));
  holder.lastCost = event.costUsd;
  holder.totalCost = event.lifetimeCostUsd ?? event.costUsd;
  if (!event.spent) {
    recordSpend(turnCost, event.usage, {
      kind: 'chat', model: holder.model, chatKey: holder.activeSessionId ? chatKey(holder) : null, title, view: holder,
    });
    event.spent = true;
  }
  renderSpend();
  return turnCost;
}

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

/** This chat, today, 7 and 30 days; click a row for its breakdown; a bar per day for the last week. */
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
    row.title = `${data.turns ? `${plural(data.turns, 'charge')}. ` : ''}Click for the breakdown`;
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

/* ---------------------------- status line ---------------------------- */

function renderStatusLine() {
  dom.slDot.className = `status-dot ${state.busy ? 'busy' : state.conversationId ? 'live' : ''}`;
  dom.slState.textContent = state.busy ? 'working' : state.conversationId ? 'ready' : 'idle';
  dom.slModel.textContent = state.model || '—';
  dom.slTools.textContent = state.toolCount == null ? '—' : String(state.toolCount);
  dom.slCost.textContent = `$${state.totalCost.toFixed(4)}`;
  dom.envModel.textContent = state.model || '—';
  dom.composerModel.textContent = state.model || '';
  renderRateLimit();
}

/* ---------------------------- usage limits ---------------------------- */

// Marks a rate-limit event already counted, so a background chat's buffered copy is not applied twice.
const LIMIT_SEEN = Symbol('rateLimitSeen');

/**
 * A subscription's usage window changed. Limits belong to the account, so
 * they are kept per provider and shared by all of its chats:
 * `state.rateLimits[providerId][windowType]`.
 */
function handleRateLimit(event, profileId = currentProfileId()) {
  const limit = event?.limit;
  if (!limit || !profileId || event[LIMIT_SEEN]) return;
  event[LIMIT_SEEN] = true;
  state.rateLimits ||= {};
  const byType = (state.rateLimits[profileId] ||= {});
  byType[limit.type || 'unknown'] = { ...limit };
  renderRateLimit();
}

/** The status bar's usage segment, for the open chat's provider; hidden off a subscription. */
function renderRateLimit() {
  const box = document.getElementById('sl-limit');
  if (!box) return;
  const profileId = currentProfileId();
  const summary = providerOf(profileId)?.type === 'claude-ai' ? Spend.limitSummary(state.rateLimits?.[profileId]) : null;
  box.hidden = !summary;
  box.classList.remove('warn', 'bad');
  if (!summary) return;
  if (summary.level !== 'ok') box.classList.add(summary.level);
  document.getElementById('sl-limit-text').textContent = summary.text;
  box.title = summary.title;
}

/* ------------------------------- theme ------------------------------- */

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
