'use strict';
/*
 * The info panel's connector list and the Connectors sheet (/mcp): one row
 * per MCP server with its status chip, Sign in and on/off switch, which
 * connectors a chat has switched off, and Refresh, which reconnects the
 * failed ones and says in one line how it went. Split from panel.js; one
 * connector's details popover and sign-in are in panel-connector-popover.js.
 */

/** The state class of a connector's raw status: connected, failed, needs-auth, pending, or ''. */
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
    box.appendChild(node('div', 'connector-foot')).appendChild(manageConnectorsLink());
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
  foot.append(count, remember, manageConnectorsLink());
  box.appendChild(foot);
  appendConnectorNote(box);
}

/** "Add or remove connectors…": the Connectors and plugins sheet (manage.js). */
function manageConnectorsLink() {
  const link = node('button', 'link-btn');
  link.textContent = 'Add or remove connectors…';
  link.title = 'Add or remove connectors, and install or turn plugins on and off';
  link.addEventListener('click', () => openManageConfig());
  return link;
}

function connectorRow(server, disabled, box) {
  const row = node('div', 'panel-row');
  const glyph = node('span', 'glyph');
  glyph.appendChild(icon('plug', { size: 14 }));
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
  const signIn = !disabled && STATUS_CLASS(server.status) === 'needs-auth' ? node('button', 'btn btn-sm', 'Sign in') : null;
  if (signIn) {
    signIn.type = 'button';
    signIn.dataset.key = 'sign-in';
    // signInConnector reports progress in the popover, so open it first.
    signIn.addEventListener('click', () => {
      openConnectorPopover(name, box, server.name);
      signInConnector(server.name);
    });
  }
  row.append(glyph, name, connectorChip(server, disabled), ...(signIn ? [signIn] : []), connectorSwitch(server.name, disabled));
  row.classList.toggle('dim', disabled);
  return row;
}

/** The chip's plain wording for each state class; the raw status stays in the tooltip when it is unknown. */
const CHIP_LABEL = { connected: 'Connected', failed: 'Failed', 'needs-auth': 'Sign-in needed', pending: 'Connecting…' };

function connectorChip(server, disabled) {
  const chip = node('span', `status-chip ${disabled ? '' : STATUS_CLASS(server.status)}`);
  chip.textContent = disabled ? 'Off' : CHIP_LABEL[STATUS_CLASS(server.status)] || 'Not checked';
  if (!disabled && server.status && !CHIP_LABEL[STATUS_CLASS(server.status)]) chip.title = server.status;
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

/** The refresh icon in a span the busy state can spin. */
function spinIcon() {
  const span = node('span', 'spin-glyph');
  span.appendChild(icon('refresh'));
  return span;
}

/** Disable every Refresh button and spin its icon while a refresh runs. */
function setConnectorsBusy(on) {
  connectorsBusy = on;
  for (const btn of [dom.mcpRefresh, connectorSheet?.refreshBtn]) {
    if (!btn) continue;
    if (!btn.querySelector('.spin-glyph')) btn.replaceChildren(spinIcon());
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
function connectorOutcome(tried, errors) {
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
    const why = (s) => (STATUS_CLASS(s.status) === 'needs-auth' ? 'sign-in needed' : errors.has(s.name) ? 'could not reconnect' : 'failed');
    const names = failing.slice(0, 3).map((s) => `${s.name} (${why(s)})`);
    if (failing.length > 3) names.push(`${failing.length - 3} more`);
    parts.push(`${failing.length} still failing: ${names.join(', ')}`);
  }
  if (starting) parts.push(`${starting} still starting`);
  if (!failing.length && !starting) parts.push(back ? 'all connectors are up' : 'All connectors are up');
  return { text: parts.join(' · '), error: failing.length > 0 };
}

/* ---------------------------- connectors sheet ---------------------------- */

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
  sub.textContent = 'Connectors this chat can use. Each one switched on adds its tools to every turn. Click a name for details.';
  const bar = node('div', 'connectors-sheet-bar');
  const refreshBtn = node('button', 'btn btn-sm btn-ghost icon-only');
  refreshBtn.type = 'button';
  refreshBtn.replaceChildren(spinIcon());
  refreshBtn.setAttribute('aria-label', 'Refresh connectors');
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

