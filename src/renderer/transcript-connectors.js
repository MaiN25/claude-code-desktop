'use strict';
/*
 * Requests from outside the chat that wait on you: a connector asking you to
 * sign in or fill a form, and another session's message held until you
 * deliver or discard it. Their text is untrusted, so it is shown as text and
 * never as markup. Split from transcript.js.
 */

/* ------------------------- connector requests ------------------------- */

const elicitationCard = (requestId) => [...document.querySelectorAll('.elicitation-card')].find((c) => c.dataset.requestId === requestId);

/** A card Claude Code withdrew, or the chat cancelled on a stop. */
function settleElicitationCard(requestId, text) {
  const card = elicitationCard(requestId);
  settleCard(card, [card?.querySelector('.permission-actions'), card?.querySelector('.elicitation-form'), card?.querySelector('.elicitation-error')], text);
}

/** One form field from the main process's checked list, as an input with its label. */
function elicitationInput(field) {
  const row = node('label', 'elicitation-field');
  const name = node('span', 'elicitation-label');
  name.textContent = field.title + (field.required ? ' *' : '');
  let input;
  if (field.type === 'boolean') {
    input = node('input');
    input.type = 'checkbox';
    input.checked = field.default === true;
    row.classList.add('elicitation-check');
  } else if (field.type === 'enum') {
    input = node('select', 'input');
    if (!field.required) input.append(new Option('', ''));
    for (const o of field.options || []) input.append(new Option(o.label || o.value, o.value));
    if (typeof field.default === 'string') input.value = field.default;
  } else {
    input = node('input', 'input');
    input.type = field.type === 'string' ? 'text' : 'number';
    if (field.type === 'integer') input.step = '1';
    if (field.default !== undefined) input.value = String(field.default);
  }
  input.dataset.field = field.name;
  row.append(name, input);
  if (field.description) {
    const hint = node('span', 'elicitation-hint muted small');
    hint.textContent = field.description;
    row.appendChild(hint);
  }
  return { row, read: () => (field.type === 'boolean' ? input.checked : input.value) };
}

/**
 * An MCP server asking for input (`mcp-elicitation`): a sign-in page to open
 * (url) or a few fields (form). Its words are shown as text, never markup, and
 * only an http(s) link is opened, through the app's external-link path. After
 * a sign-in, the server is reconnected and the connectors panel read again.
 */
function addElicitationCard(event) {
  if (elicitationCard(event.requestId)) return;
  sealStream(MAIN_LANE);
  const { requestId, server, mode } = event;
  const card = node('div', 'permission elicitation-card');
  card.dataset.requestId = requestId;
  const title = node('div', 'permission-title');
  const who = node('strong');
  who.textContent = server || 'A connector';
  title.append(who, mode === 'url' ? ' asks you to sign in' : ' asks for details');
  card.appendChild(title);
  if (event.message) {
    const message = node('div', 'elicitation-message');
    message.textContent = event.message;
    card.appendChild(message);
  }
  const error = node('div', 'elicitation-error small');
  error.hidden = true;
  const actions = node('div', 'permission-actions');
  const answer = elicitationAnswerer(requestId, actions, error);
  if (mode === 'url') addElicitationSignIn(card, actions, event, answer);
  else addElicitationForm(card, actions, error, event, answer);
  card.append(error, actions);
  appendTurn(MAIN_LANE, card);
  autoScroll(true);
}

/**
 * Send an answer and settle the card with `label`; true when it was taken.
 * A failure shows under the card and turns its buttons back on.
 */
function elicitationAnswerer(requestId, actions, error) {
  return async (action, content, label) => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    const r = await bridge.respondToElicitation({ conversationId: state.conversationId, requestId, action, content });
    if (r?.ok || /no longer waiting/i.test(r?.error || '')) {
      settleElicitationCard(requestId, r?.ok ? label : 'No longer waiting for an answer.');
      return Boolean(r?.ok);
    }
    error.textContent = r?.error || 'Could not send the answer.';
    error.hidden = false;
    for (const b of actions.querySelectorAll('button')) b.disabled = false;
    return false;
  };
}

/** The connector's sign-in link when it is a web (http or https) address, else null. */
function signInLink(url) {
  try {
    const u = new URL(url || '');
    if (u.protocol === 'https:' || u.protocol === 'http:') return u;
  } catch {
    /* no usable link */
  }
  return null;
}

/** A sign-in request: where the link goes, and Open, Done and Skip sign-in. */
function addElicitationSignIn(card, actions, { server, url }, answer) {
  const where = node('div', 'elicitation-url small muted');
  const safe = signInLink(url);
  where.textContent = safe ? `Opens ${safe.host} in your browser.` : 'The connector sent no web link to open.';
  card.appendChild(where);
  const open = node('button', 'btn btn-accent btn-sm');
  open.textContent = 'Open sign-in page';
  open.disabled = !safe;
  const done = node('button', 'btn btn-sm');
  done.textContent = 'Done';
  const cancel = node('button', 'btn btn-sm');
  cancel.textContent = 'Skip sign-in';
  actions.append(cancel, done, open);
  open.addEventListener('click', () => safe && window.open(safe.href, '_blank'));
  done.addEventListener('click', async () => {
    const conversationId = state.conversationId;
    if (!(await answer('accept', undefined, 'Signed in. Reconnecting…'))) return;
    await reconnectAfterSignIn(card, server, conversationId);
  });
  cancel.addEventListener('click', () => answer('cancel', undefined, 'Sign-in cancelled.'));
}

/** Reconnect the server after a sign-in and say on the card whether it is connected. */
async function reconnectAfterSignIn(card, server, conversationId) {
  const r = await bridge.reconnectMcp({ conversationId, name: server });
  if (conversationId !== state.conversationId) return;
  await refreshConnectors();
  const now = (state.connectors || []).find((s) => s.name === server);
  const outcome = card.querySelector(':scope > .permission-outcome');
  if (outcome) {
    outcome.textContent = !r?.ok
      ? `Signed in, but could not reconnect: ${r?.error || 'unknown error'}`
      : now?.status === 'connected' ? `Signed in. ${server} is connected.` : `Signed in. ${server}: ${now?.status || 'status unknown'}.`;
  }
}

/** A form request: its fields with Decline and Submit, or only Decline when it cannot be shown. */
function addElicitationForm(card, actions, error, event, answer) {
  const decline = node('button', 'btn btn-sm');
  decline.textContent = 'Decline';
  decline.addEventListener('click', () => answer('decline', undefined, 'Declined.'));
  actions.appendChild(decline);
  if (!Array.isArray(event.fields)) {
    error.textContent = 'This form asks for something the app cannot show, so it can only be declined.';
    error.hidden = false;
    return;
  }
  const form = node('div', 'elicitation-form');
  const reads = {};
  for (const field of event.fields) {
    const { row, read } = elicitationInput(field);
    reads[field.name] = read;
    form.appendChild(row);
  }
  card.appendChild(form);
  const submit = node('button', 'btn btn-accent btn-sm');
  submit.textContent = 'Submit';
  submit.addEventListener('click', () => {
    const content = {};
    for (const [name, read] of Object.entries(reads)) content[name] = read();
    answer('accept', content, 'Sent.');
  });
  actions.appendChild(submit);
}

/* ------------------------- held peer messages ------------------------- */

const HOLD_OUTCOMES = {
  delivered: 'Delivered.',
  denied: 'Discarded.',
  expired: 'Expired: no one answered in time.',
  refused: 'Refused by your settings.',
  dropped: 'Dropped by Claude Code.',
  discarded: 'Discarded: the chat ended first.',
  gone: 'No longer waiting: it was already delivered or dropped.',
};

const holdCard = (holdId) => [...document.querySelectorAll('.peer-hold-card')].find((c) => c.dataset.holdId === holdId);

/** "4:05 left" until the deadline; the timer lives on the card and ends with it. */
function tickHoldCountdown(card) {
  clearTimeout(card.holdTimer);
  const clock = card.querySelector('.peer-hold-clock');
  const expiresAt = Number(card.dataset.expiresAt);
  if (!clock || !expiresAt || card.classList.contains('resolved')) return;
  const left = Math.ceil((expiresAt - Date.now()) / 1000);
  if (left <= 0) {
    clock.textContent = 'Expiring…';
    return;
  }
  clock.textContent = `${Format.countdown(left)} left to answer`;
  card.holdTimer = setTimeout(() => tickHoldCountdown(card), 1000);
}

/** Fill a held-message card from its event; a repeat for the same holdId updates it. */
function fillHoldCard(card, event) {
  const title = card.querySelector('.permission-title');
  const who = node('strong');
  who.textContent = event.name || event.fromSession || 'another chat';
  title.replaceChildren('A message from ', who, ' is waiting');

  const preview = card.querySelector('pre');
  const notes = [];
  if (typeof event.preview === 'string' && event.preview) {
    preview.textContent = event.preview;
    preview.hidden = false;
    if (event.previewCut) notes.push('Shortened.');
  } else {
    preview.hidden = true;
    notes.push('No preview from Claude Code.');
  }
  if (event.otherBlocks > 0) notes.push(`${event.otherBlocks} attachment${event.otherBlocks > 1 ? 's' : ''} not shown.`);
  notes.push(event.canDeliver
    ? 'Claude has not seen it yet. Deliver hands it to Claude.'
    : 'Your settings hold messages from other chats: it can only be discarded here.');
  card.querySelector('.peer-hold-note').textContent = notes.join(' ');

  card.querySelector('.peer-hold-deliver').hidden = !event.canDeliver;
  if (event.expiresAt) card.dataset.expiresAt = String(event.expiresAt);
  else delete card.dataset.expiresAt;
  card.querySelector('.peer-hold-clock').hidden = !event.expiresAt;
  tickHoldCountdown(card);
}

/** Settle a held-message card with its outcome; a "waiting" one takes its final word too. */
function settleHoldCard(card, label) {
  if (!card) return;
  clearTimeout(card.holdTimer);
  // It is no longer waiting: the title says what it was.
  const tail = card.querySelector('.permission-title')?.lastChild;
  if (tail?.nodeType === Node.TEXT_NODE) tail.textContent = ' was held';
  if (card.dataset.waiting) {
    delete card.dataset.waiting;
    const outcome = card.querySelector(':scope > .permission-outcome:not(.peer-hold-note):not(.peer-hold-clock)');
    if (outcome) outcome.textContent = label;
    return;
  }
  settleCard(card, [card.querySelector('.permission-actions'), card.querySelector('.peer-hold-clock')], label);
}

/**
 * Another session's message that Claude Code holds until a person answers
 * (`peer-hold`). The preview is the sender's untrusted words, shown as text.
 * Everything the card needs is on it, so a background chat's replay builds the
 * same card, and its countdown runs from the absolute deadline.
 */
function handleHeldPeerMessage(event) {
  const existing = holdCard(event.holdId);
  if (existing) {
    if (!existing.classList.contains('resolved')) fillHoldCard(existing, event);
    return;
  }
  sealStream(MAIN_LANE);
  const conversationId = event.conversationId || state.conversationId;
  const parts = newHoldCard(event);
  parts.deliver.addEventListener('click', () => answerHeldPeer(parts, conversationId, event.holdId, 'deliver'));
  parts.deny.addEventListener('click', () => answerHeldPeer(parts, conversationId, event.holdId, 'deny'));
  appendTurn(MAIN_LANE, parts.card);
  autoScroll(true);
}

/** A new held-message card, filled from its event: title, preview, note, countdown, Discard and Deliver. */
function newHoldCard(event) {
  const card = node('div', 'permission peer-hold-card');
  card.dataset.holdId = event.holdId;
  const preview = node('pre', 'quoted');
  const note = node('div', 'permission-outcome peer-hold-note');
  const clock = node('div', 'permission-outcome peer-hold-clock');
  const actions = node('div', 'permission-actions');
  const deliver = node('button', 'btn btn-accent btn-sm peer-hold-deliver');
  deliver.textContent = 'Deliver';
  const deny = node('button', 'btn btn-sm');
  deny.textContent = 'Discard';
  actions.append(deny, deliver);
  card.append(node('div', 'permission-title'), preview, note, clock, actions);
  fillHoldCard(card, event);
  return { card, note, deliver, deny };
}

/** Deliver or discard a held message, and show on its card what became of it. */
async function answerHeldPeer({ card, note, deliver, deny }, conversationId, holdId, decision) {
  deliver.disabled = deny.disabled = true;
  const r = await bridge.decideHeldPeer({ conversationId, holdId, decision });
  if (!r?.ok) {
    if (/no longer running/i.test(r?.error || '')) return settleHoldCard(card, 'No longer waiting: the chat is closed.');
    note.textContent = `Could not answer: ${r?.error || 'unknown error'}`;
    deliver.disabled = deny.disabled = false;
    return;
  }
  if (r.outcome === 'not-decidable') {
    // A setting now holds it: it stays held, and can only be denied.
    deliver.hidden = true;
    deny.disabled = false;
    note.textContent = 'Your settings now hold this message: it can only be discarded here.';
    return;
  }
  if (r.outcome === 'waiting') {
    settleHoldCard(card, 'Delivered when Claude is free to read it.');
    card.dataset.waiting = '1';
    return;
  }
  settleHoldCard(card, HOLD_OUTCOMES[r.outcome] || (decision === 'deliver' ? HOLD_OUTCOMES.delivered : HOLD_OUTCOMES.denied));
}

/** A held message delivered, denied, expired or dropped (`peer-hold-settled`). */
function handleHeldPeerSettled(event) {
  settleHoldCard(holdCard(event.holdId), HOLD_OUTCOMES[event.outcome] || `Ended: ${event.outcome}.`);
}
