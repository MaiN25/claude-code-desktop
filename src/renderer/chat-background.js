'use strict';
/* Background chats: parking the open chat when you switch away, kept idle chats and their countdowns, buffering
 * events for chats off screen, the sidebar's "In the background" rows, the badge and notifications. Split from
 * chat.js so the parking rules sit together; how an event changes a parked chat's status is decided in views.js. */

/* --------------------------- background chats --------------------------- */

// Everything that belongs to one open chat. Parking a chat moves these, and
// its transcript nodes, aside; returning to it puts them back and replays
// whatever arrived meanwhile through the normal event handler.
const VIEW_FIELDS = [
  ...Object.keys(chatDefaults()),
  'conversationId', 'activeSessionId', 'activeProfileId', 'profileId', 'cwd', 'pendingResume',
  'lanes', 'toolIndex', 'subsessions', 'pendingTasks', 'orphanCards', 'agentIndex',
  'busy', 'queuedCount', 'pushed', 'stopping', 'permissionMode', 'models', 'modelsFor', 'chosenModel', 'effort',
];

const findView = (test) => [...state.views.values()].find(test) || null;

/**
 * A background chat you switched to stays listed with the others while it
 * still runs. It is not a parked view (state.views holds only chats off
 * screen), just a marker: { conversationId, title, since }.
 */
const onScreenBgRunning = () =>
  Boolean(state.onScreenBg && state.conversationId === state.onScreenBg.conversationId && (state.busy || state.bgTasks?.length));

function currentTitle() {
  const s = state.sessionsByKey.get(chatKey());
  return s?.title || dom.messages.querySelector('.bubble-user')?.textContent?.slice(0, 60) || 'New chat';
}

/**
 * Move the open chat aside so the window can show another. A running one is
 * listed under "In the background"; an idle one is kept, unlisted, so other
 * sessions can still message its CLI. Returns false when it should close.
 */
function parkCurrentChat() {
  closeImageLightbox();
  if (!state.conversationId) return false;
  // Background subagents die with the chat's process, so a chat that still
  // has some keeps running in the background like a busy one.
  const working = Boolean(state.busy || state.bgTasks?.length);
  if (!working && !keepIdleMs()) return false;
  const since = onScreenBgRunning() ? state.onScreenBg.since : Date.now();
  state.onScreenBg = null;
  const view = { saved: {}, buffered: [], status: 'working', title: currentTitle(), since, kept: !working };
  for (const field of VIEW_FIELDS) view.saved[field] = state[field];
  // A chat sent before its id arrived keeps its unsaved choices with it,
  // for its init event to file under the right key when it is replayed.
  view.pendingChoices = { off: state.mcpOff.pending, model: state.chatModels.pending };
  dropPendingChoices();
  // Held messages still waiting on screen go on waiting in the background (see bufferEvent).
  const waitingHolds = [...dom.messages.querySelectorAll('.peer-hold-card:not(.resolved)')].map((c) => c.dataset.holdId);
  if (waitingHolds.length) view.holds = new Set(waitingHolds);
  view.nodes = [...dom.messages.childNodes].filter((n) => n !== dom.emptyState);
  for (const n of view.nodes) n.remove();
  state.views.set(state.conversationId, view);
  // Fresh containers for whatever opens next; the parked chat keeps its own.
  state.conversationId = null;
  state.lanes = new Map();
  state.toolIndex = new Map();
  state.subsessions = new Map();
  state.pendingTasks = new Map();
  state.orphanCards = new Map();
  state.agentIndex = [];
  state.queuedCount = 0;
  state.busy = false;
  if (view.kept) armIdleExpiry(view);
  if (view.holds?.size) {
    // As in bufferEvent: shown as needing you, and a kept chat does not expire.
    view.underHold = view.status;
    view.status = 'needs-you';
    clearTimeout(view.expiry);
    view.expiry = null;
  }
  if (view.kept) capIdleViews();
  updateBadge();
  return true;
}

/* Kept idle chats: parked views with status 'idle'. They are not listed, not
 * counted in the badge, and close themselves after the chosen time. */

const KEEP_IDLE_MAX = 5;

/** How long a chat left idle stays reachable, in ms: Infinity until quit, 0 when off. */
function keepIdleMs() {
  const choice = state.keepIdle || '15';
  if (choice === 'off') return 0;
  if (choice === 'quit') return Infinity;
  return Number(choice) * 60_000 || 0;
}

/** Mark a kept chat idle and start its countdown afresh. */
function armIdleExpiry(view) {
  clearTimeout(view.expiry);
  view.expiry = null;
  view.status = 'idle';
  view.idleSince = Date.now();
  const ms = keepIdleMs();
  if (!ms) return dropIdleView(view);
  if (ms === Infinity) return;
  view.expiry = setTimeout(() => {
    view.expiry = null;
    if (state.views.get(view.saved.conversationId) !== view || view.status !== 'idle') return;
    // Background subagents die with the process: wait another round for them.
    if (view.saved.bgTasks?.length) armIdleExpiry(view);
    else dropIdleView(view);
  }, ms);
}

/** Close a kept idle chat's CLI and let its view go. Its history stays on disk. */
function dropIdleView(view) {
  clearTimeout(view.expiry);
  view.expiry = null;
  if (state.views.get(view.saved.conversationId) === view) state.views.delete(view.saved.conversationId);
  view.nodes = [];
  view.buffered = [];
  bridge.disposeConversation({ conversationId: view.saved.conversationId });
}

/**
 * A parked chat whose work finished is listed as "Finished" and badged, as
 * with keeping off, but its process stays for the chosen time like a kept
 * chat. When the time runs out unopened, the process closes and the row goes.
 * Keeping off (or until quit) sets no countdown: the row stays until opened.
 */
function armFinishedExpiry(view) {
  clearTimeout(view.expiry);
  view.expiry = null;
  const ms = keepIdleMs();
  if (!ms || ms === Infinity) return;
  view.expiry = setTimeout(() => {
    view.expiry = null;
    if (state.views.get(view.saved.conversationId) !== view || view.status !== 'done' || view.holds?.size) return;
    // Background subagents die with the process: wait another round for them.
    if (view.saved.bgTasks?.length) return armFinishedExpiry(view);
    dropIdleView(view);
    updateBadge();
    renderSessions();
  }, ms);
}

/** At most KEEP_IDLE_MAX idle chats keep a process: past that, the oldest closes. */
function capIdleViews() {
  const idle = [...state.views.values()].filter((v) => v.status === 'idle').sort((a, b) => a.idleSince - b.idleSince);
  while (idle.length > KEEP_IDLE_MAX) dropIdleView(idle.shift());
}

/** The setting changed: Off closes every kept idle chat, otherwise countdowns restart at the new length. */
function applyKeepIdle() {
  for (const view of [...state.views.values()]) {
    if (view.status === 'idle') armIdleExpiry(view);
    else if (view.status === 'done') armFinishedExpiry(view);
  }
}

/** Return to a parked chat: its transcript, its panels, then what it did meanwhile. */
async function resumeParked(view) {
  // Out of the list first, so parking the chat being left cannot close this one to stay under the cap.
  clearTimeout(view.expiry);
  view.expiry = null;
  state.views.delete(view.saved.conversationId);
  // Switched before the first await, as in newChat, so its events go straight to it.
  const leaving = leaveCurrent();
  clearMessages();
  dom.emptyState.hidden = true;
  for (const n of view.nodes) dom.messages.appendChild(n);
  for (const field of VIEW_FIELDS) state[field] = view.saved[field];
  dropPendingChoices();
  if (view.pendingChoices?.off) state.mcpOff.pending = view.pendingChoices.off;
  if (view.pendingChoices?.model) state.chatModels.pending = view.pendingChoices.model;
  dom.permissionMode.value = state.permissionMode;
  setBusy(state.busy);
  // Replayed before any await: live events for this chat now come straight
  // to the screen, and must land after the ones it buffered while parked.
  state.replayingBuffer = true;
  try {
    for (const event of view.buffered) handleConversationEvent(event);
  } finally {
    state.replayingBuffer = false;
  }
  view.buffered = [];
  const epoch = chatEpoch;
  await Promise.all([leaving, state.cwd ? setCwd(state.cwd) : null]);
  // Another chat opened meanwhile: the rest would draw over it.
  if (epoch !== chatEpoch) return;
  state.onScreenBg = { conversationId: state.conversationId, title: view.title, since: view.since };
  if (!onScreenBgRunning()) state.onScreenBg = null;
  renderChatPanels();
  renderModelPicker();
  renderProfileSwitch();
  restoreDraft();
  updateBadge();
  renderSessions();
  autoScroll(true);
  pinToBottom(600);
}

/** An event for a chat that is not on screen: keep it, and say if it needs you (the rules are Views.nextViewState). */
function bufferEvent(view, event) {
  // Stamp the arrival time so replay (e.g. a compaction card's timer) measures from now, not from the switch back.
  if (event.at == null) event.at = Date.now();
  view.buffered.push(event);
  const s = view.saved;
  // Apply usage limits now; handleRateLimit marks the event so the replay skips it.
  if (event.kind === 'rate-limit') handleRateLimit(event, currentProfileId(s));
  if (event.kind === 'init') {
    if (!s.activeSessionId && s.subChatParent) {
      linkSubChat(sessionKey(currentProfileId(s), event.sessionId), s.subChatParent);
      s.subChatParent = null;
    }
    if (!s.activeSessionId && s.newChatGroupId) {
      const group = groupById(s.newChatGroupId);
      if (group) addToGroup(group, sessionKey(currentProfileId(s), event.sessionId));
      s.newChatGroupId = null;
    }
    s.activeSessionId = event.sessionId;
  }
  // Kept now so an idle chat's countdown knows; the replay sets the same list again.
  if (event.kind === 'background-tasks') s.bgTasks = event.tasks || [];
  const next = Views.nextViewState(view, event);
  if (next.drop) {
    dropIdleView(view);
    updateBadge();
    renderSessions();
    return;
  }
  if (event.kind === 'turn-end') applyTurnCost(s, event, view.title);
  view.status = next.status;
  view.underHold = next.underHold;
  view.holds = next.holds;
  s.busy = next.busy;
  s.queuedCount = next.queuedCount;
  if (next.timer === 'clear') {
    clearTimeout(view.expiry);
    view.expiry = null;
  } else if (next.timer === 'idle') armIdleExpiry(view);
  else if (next.timer === 'finished') armFinishedExpiry(view);
  if (next.notify) notify(next.notify.title, next.notify.body, view);
  updateBadge();
  renderSessions();
}

function routeConversationEvent(event) {
  if (closing.has(event.conversationId)) return;
  if (state.conversationId && event.conversationId === state.conversationId) return handleConversationEvent(event);
  const view = state.views.get(event.conversationId);
  if (view) return bufferEvent(view, event);
  // App-level notices (no conversation) go to the screen. Events for a chat
  // this renderer does not know (e.g. one left running before a reload) are
  // dropped: nothing here could answer them.
  if (!event.conversationId) return handleConversationEvent(event);
  if (starting && !state.conversationId && startNotices.length < 200) startNotices.push(event);
}

const VIEW_STATUS = {
  working: 'Working…',
  'needs-you': 'Needs your OK',
  done: 'Finished',
  error: 'Stopped with an error',
};

/** The sidebar's "In the background" rows, above everything else. */
function renderBackgroundChats() {
  if (state.onScreenBg && !onScreenBgRunning()) state.onScreenBg = null;
  // Kept idle chats are not listed: nothing is happening in them.
  const listed = [...state.views.values()].filter((v) => v.status !== 'idle');
  if (!listed.length && !state.onScreenBg) return;
  sectionHeader('In the background');
  if (state.onScreenBg) renderOnScreenBackgroundChat(state.onScreenBg);
  for (const view of listed) {
    // A wrapper holds two sibling buttons: a button cannot contain a button.
    const wrap = node('div', 'bg-row');
    const row = node('button', `bg-chat ${view.status}`);
    const dot = node('span', 'bg-dot');
    const title = node('span', 'bg-title');
    title.textContent = view.title;
    const status = node('span', 'bg-status');
    status.textContent = VIEW_STATUS[view.status] || view.status;
    const close = node('button', 'bg-close');
    close.type = 'button';
    close.appendChild(icon('close', { size: 12 }));
    close.title = view.status === 'working' ? 'Stop and close chat' : 'Close chat';
    close.setAttribute('aria-label', 'Close chat');
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeParked(view);
    });
    row.append(dot, title, status);
    row.title = `${view.title}\n${status.textContent} · started ${relativeTime(view.since)}`;
    row.addEventListener('click', () => resumeParked(view));
    wrap.append(row, close);
    dom.sessionList.appendChild(wrap);
  }
}

/** The running background chat you are looking at: marked, and a click on it does nothing. */
function renderOnScreenBackgroundChat(shown) {
  const row = node('button', 'bg-chat working on-screen');
  row.setAttribute('aria-current', 'true');
  const dot = node('span', 'bg-dot');
  const title = node('span', 'bg-title');
  title.textContent = shown.title;
  const status = node('span', 'bg-status');
  status.textContent = `${VIEW_STATUS.working} · on screen`;
  row.append(dot, title, status);
  row.title = `${shown.title}\n${status.textContent} · started ${relativeTime(shown.since)}`;
  row.addEventListener('click', () => dom.input.focus());
  dom.sessionList.appendChild(row);
}

/**
 * Close a background chat: its CLI and everything that CLI started are
 * stopped, and its transcript nodes are let go. Its history stays on disk.
 */
async function closeParked(view) {
  if (view.status === 'working') {
    const ok = await askConfirm('Stop this chat?', `"${view.title}" is still working. Closing stops it; its history so far is saved.`, 'Stop and close');
    if (!ok) return;
  }
  clearTimeout(view.expiry);
  state.views.delete(view.saved.conversationId);
  view.nodes = [];
  view.buffered = [];
  await bridge.disposeConversation({ conversationId: view.saved.conversationId });
  updateBadge();
  renderSessions();
}

/**
 * Dock badge: background chats that finished or need you. A running chat on
 * screen is listed with them but never counts: it is working, and in view.
 * Kept idle chats never count either.
 */
function updateBadge() {
  const waiting = [...state.views.values()].filter((v) => v.status !== 'working' && v.status !== 'idle').length;
  bridge.setBadge({ text: waiting ? String(waiting) : '' });
}

function notify(title, body, view = null) {
  try {
    const n = new Notification(title, { body, silent: false });
    n.onclick = () => {
      bridge.focusWindow();
      if (view && state.views.has(view.saved.conversationId)) resumeParked(view);
    };
  } catch {
    /* notifications unavailable: the sidebar and badge still say it */
  }
}
