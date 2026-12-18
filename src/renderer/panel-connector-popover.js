'use strict';
/*
 * One connector's details popover, opened from its name in the panel or the
 * Connectors sheet: status, error, facts, Reconnect, the switch, and Sign in,
 * which waits on a browser OAuth sign-in or, on an older Claude Code, on a
 * sign-in card in the chat. Split from panel-connectors.js, which draws the
 * rows and re-fills this popover whenever the connector list changes.
 */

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
  if (!disabled && STATUS_CLASS(server.status) === 'needs-auth') appendPopoverSignIn(pop, server);
  const facts = connectorFacts(server);
  if (facts.children.length) pop.el.append(facts);

  if (pop.result) {
    const line = node('div', `connector-note small${pop.result.error ? ' error' : ''}`);
    line.setAttribute('role', 'status');
    line.textContent = pop.result.text;
    pop.el.append(line);
  }
  pop.el.append(popoverActions(pop, server, disabled));

  if (focused) {
    const again = pop.el.querySelector(`[data-key="${focused}"]`);
    (again && !again.disabled ? again : pop.el).focus();
  }
  placeConnectorPopover();
}

/** Sign in (and Stop sign-in while a browser sign-in is under way), and the /mcp hint when no sign-in page came. */
function appendPopoverSignIn(pop, server) {
  const hint = node('div', 'connector-pop-hint connector-sign-in');
  const waiting = signInWait?.name === server.name && signInWait.polling;
  const signIn = node('button', `btn btn-sm btn-accent${pop.busy || waiting ? ' spinning' : ''}`);
  signIn.type = 'button';
  signIn.dataset.key = 'sign-in';
  signIn.textContent = 'Sign in';
  signIn.disabled = pop.busy || waiting;
  signIn.addEventListener('click', () => signInConnector(server.name));
  if (waiting) {
    const cancel = node('button', 'btn btn-sm');
    cancel.type = 'button';
    cancel.dataset.key = 'sign-in-cancel';
    cancel.textContent = 'Stop sign-in';
    cancel.addEventListener('click', () => cancelConnectorSignIn());
    hint.append(signIn, cancel, node('span', 'muted small', ' Finish signing in in your browser…'));
  } else {
    hint.append(signIn, node('span', 'muted small', ' Needs sign-in. Opens its sign-in page in your browser.'));
  }
  pop.el.append(hint);
  // No sign-in card came: the CLI's own /mcp is the way left.
  if (signInWait?.name === server.name && signInWait.fallback) {
    pop.el.append(
      node(
        'div',
        'connector-pop-hint',
        'No sign-in page came from the connector. Run <code>claude</code> in a terminal, type <code>/mcp</code> and sign in there, then Reconnect.',
      ),
    );
  }
}

/** Where it is defined, server, tools, type and address; a fact with no value is left out. */
function connectorFacts(server) {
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
  return facts;
}

/** Reconnect and the on/off switch. */
function popoverActions(pop, server, disabled) {
  const actions = node('div', 'connector-pop-actions');
  const reconnect = node('button', `btn btn-sm${pop.busy ? ' spinning' : ''}`);
  reconnect.type = 'button';
  reconnect.dataset.key = 'reconnect';
  reconnect.append(spinIcon(), ' Reconnect');
  reconnect.disabled = pop.busy || disabled;
  reconnect.setAttribute('aria-busy', String(pop.busy));
  if (disabled) reconnect.title = 'Switch it on first';
  reconnect.addEventListener('click', () => reconnectConnector(server.name));
  const toggle = node('label', 'connector-pop-toggle muted small');
  const sw = connectorSwitch(server.name, disabled);
  sw.dataset.key = 'switch';
  toggle.append(document.createTextNode('On in this chat'), sw);
  const ask = node('label', 'connector-pop-toggle muted small');
  const askSwitch = node('button', `switch switch-sm${server.alwaysAsk ? ' on' : ''}`);
  askSwitch.type = 'button';
  askSwitch.dataset.key = 'always-ask';
  askSwitch.setAttribute('role', 'switch');
  askSwitch.setAttribute('aria-checked', String(Boolean(server.alwaysAsk)));
  askSwitch.setAttribute('aria-label', `Always ask before using ${server.name}`);
  askSwitch.title = 'Ask before every action of this connector, even in auto or bypass mode';
  askSwitch.addEventListener('click', () => setAlwaysAsk(server.name, !server.alwaysAsk));
  ask.append(document.createTextNode('Always ask'), askSwitch);
  actions.append(reconnect, toggle, ask);
  return actions;
}

/** Force prompts for a connector under auto and bypass modes, or stop forcing them. */
async function setAlwaysAsk(name, ask) {
  const conversationId = state.conversationId;
  if (!conversationId || !connectorPop) return;
  const reply = await bridge.setMcpAlwaysAsk({ conversationId, name, ask });
  if (state.conversationId !== conversationId) return;
  if (reply?.ok) {
    const server = state.connectors.find((s) => s.name === name);
    if (server) server.alwaysAsk = ask;
    if (connectorPop) connectorPop.result = { text: ask ? 'Will ask before every action, even in auto or bypass mode.' : 'Back to the chat\'s permission mode.' };
  } else if (connectorPop) {
    connectorPop.result = { error: true, text: `Could not change it: ${reply?.error || 'unknown error'}` };
  }
  renderConnectors();
}

const SIGN_IN_WAIT_MS = 5000;
const SIGN_IN_POLL_MS = 2000;
const SIGN_IN_POLL_LIMIT_MS = 3 * 60 * 1000;
let connectorPop = null; // { el, name, list, anchor, busy, result, listeners }
let signInWait = null; // { name, conversationId, timer, asked, fallback, polling }

/** A sign-in or reconnect has ended: the popover, if still open, stops spinning and shows `result`. */
function settleConnectorPopover(result) {
  if (connectorPop) {
    connectorPop.busy = false;
    connectorPop.result = result;
  }
  renderConnectors();
}

/** "Connected, 12 tools." for a connector that came up. */
const connectorConnectedText = (server) => (server.toolCount != null ? `Connected, ${server.toolCount} tools.` : 'Connected.');

/**
 * The popover's Sign in: Claude Code starts the server's OAuth sign-in and
 * hands back its page, which opens in the browser; Claude Code catches the
 * redirect on localhost itself. The status is read every 2s for up to 3 min
 * until the server connects. A Claude Code without that call, or one that
 * fails to start it, gets the older way (signInByReconnect).
 */
async function signInConnector(name) {
  const pop = connectorPop;
  if (!pop || pop.busy) return;
  cancelConnectorSignIn(false);
  if (!state.conversationId && !(await ensureConversation())) {
    pop.result = { error: true, text: 'Could not start this chat to sign in.' };
    return fillConnectorPopover();
  }
  const conversationId = state.conversationId;
  const wait = { name, conversationId, asked: false, fallback: false, polling: false };
  signInWait = wait;
  pop.busy = true;
  pop.result = { text: 'Starting sign-in…' };
  fillConnectorPopover();
  const reply = await bridge.mcpAuthenticate({ conversationId, name });
  if (signInWait !== wait || conversationId !== state.conversationId) return;
  if (reply?.unsupported) return signInByReconnect(wait);
  const settle = (result, fallback = false) => {
    wait.fallback = fallback;
    settleConnectorPopover(result);
  };
  if (!reply?.ok) return settle({ error: true, text: `Could not start sign-in: ${reply?.error || 'unknown error'}` }, true);
  if (reply.url) window.open(reply.url, '_blank');
  wait.polling = true;
  settle(reply.url ? null : { text: 'Checking the connection…' });
  const deadline = Date.now() + SIGN_IN_POLL_LIMIT_MS;
  const poll = async () => {
    if (signInWait !== wait || conversationId !== state.conversationId) return;
    const read = await readConnectorStatus(conversationId);
    if (read.stale || signInWait !== wait) return;
    const now = state.connectors.find((s) => s.name === name);
    if (read.ok && STATUS_CLASS(now?.status) === 'connected') {
      signInWait = null;
      return settle({ text: connectorConnectedText(now) });
    }
    if (Date.now() >= deadline) {
      signInWait = null;
      return settle({ error: true, text: 'Sign-in did not finish within 3 minutes. Sign in again to retry.' });
    }
    wait.timer = setTimeout(poll, SIGN_IN_POLL_MS);
  };
  wait.timer = setTimeout(poll, SIGN_IN_POLL_MS);
}

/** Stop waiting for a browser sign-in. Claude Code drops its flow when a newer one starts. */
function cancelConnectorSignIn(render = true) {
  const wait = signInWait;
  if (!wait) return;
  clearTimeout(wait.timer);
  signInWait = null;
  if (render) settleConnectorPopover(wait.polling ? { text: 'Sign-in cancelled.' } : null);
}

/**
 * The older Sign in: reconnect the server, which should bring a sign-in
 * card into the chat (an MCP URL elicitation). If none comes within ~5s, or
 * the reconnect ends without one, the popover says to use the CLI's /mcp.
 */
async function signInByReconnect(wait) {
  const { name, conversationId } = wait;
  const giveUp = (text = 'Still needs sign-in.') => {
    if (signInWait !== wait || wait.asked) return;
    clearTimeout(wait.timer);
    wait.fallback = true;
    settleConnectorPopover({ error: true, text });
  };
  wait.timer = setTimeout(giveUp, SIGN_IN_WAIT_MS);
  if (connectorPop) {
    connectorPop.busy = true;
    connectorPop.result = { text: 'Asking the connector for a sign-in page…' };
    fillConnectorPopover();
  }
  const reply = await bridge.reconnectMcp({ conversationId, name });
  if (signInWait !== wait || wait.asked || conversationId !== state.conversationId) return;
  const read = await readConnectorStatus(conversationId);
  if (read.stale || signInWait !== wait || wait.asked) return;
  const now = state.connectors.find((s) => s.name === name);
  if (reply?.ok && STATUS_CLASS(now?.status) === 'connected') {
    clearTimeout(wait.timer);
    signInWait = null;
    return settleConnectorPopover({ text: 'Connected.' });
  }
  giveUp(reply?.ok ? undefined : `Could not reconnect: ${reply?.error || 'unknown error'}`);
}

/** boot.js: a connector's request reached the chat, so a waiting Sign in is answered there. */
function noteConnectorElicitation(server) {
  const wait = signInWait;
  // A browser sign-in under way keeps its own wait; the card answers itself.
  if (!wait || wait.polling || wait.name !== server || wait.conversationId !== state.conversationId) return;
  wait.asked = true;
  clearTimeout(wait.timer);
  signInWait = null;
  settleConnectorPopover({ text: 'A sign-in card is waiting in the chat.' });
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
      else if (kind === 'connected') result = { text: connectorConnectedText(now) };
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

