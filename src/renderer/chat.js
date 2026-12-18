'use strict';
/* Conversation control: the banner, busy state, new and opened chats, attaching a chat to its process, sub-chats.
 * Sending is in chat-send.js, parked chats in chat-background.js, the archive and worktree dialogs in chat-archive.js. */

/* ------------------------- conversation control ------------------------- */

let bannerTimer = null;

/**
 * The strip above the message box. Problems stay until closed or replaced;
 * `info` is for progress and results, which `hideAfter` (ms) clears on its own.
 * Every banner has a close button, so none can get stuck on screen.
 */
function showBanner(text, remedy, { info = false, hideAfter = 0 } = {}) {
  clearTimeout(bannerTimer);
  dom.banner.innerHTML = '';
  dom.banner.classList.toggle('info', info);
  const body = node('div', 'banner-body');
  const line = node('div');
  line.textContent = text;
  body.appendChild(line);
  if (remedy) {
    const hint = node('div', 'remedy');
    hint.textContent = remedy;
    body.appendChild(hint);
  }
  const close = node('button', 'banner-close');
  close.textContent = '✕';
  close.title = 'Dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', clearBanner);
  dom.banner.append(body, close);
  dom.banner.hidden = false;
  if (hideAfter) bannerTimer = setTimeout(clearBanner, hideAfter);
}

/** For results that need no action: shown briefly, then gone. */
const BANNER_RESULT_MS = 8000;
const showResult = (text, remedy) => showBanner(text, remedy, { info: true, hideAfter: BANNER_RESULT_MS });

function clearBanner() {
  clearTimeout(bannerTimer);
  dom.banner.hidden = true;
  dom.banner.innerHTML = '';
}

function setBusy(busy) {
  state.busy = busy;
  dom.sendBtn.hidden = busy;
  dom.stopBtn.hidden = !busy;
  dom.statusHint.textContent = busy
    ? `Working… Enter queues · ${shortcutLabel('interrupt') ? `${shortcutLabel('interrupt')} stops` : 'Stop button stops'}`
    : 'Enter to send · ⇧Enter new line';
  if (!busy) state.queuedCount = 0;
  renderStatusLine();
  // A background chat brought on screen leaves "In the background" once it goes idle.
  if (!busy && state.onScreenBg && !onScreenBgRunning()) {
    state.onScreenBg = null;
    renderSessions();
  }
}

/**
 * Clear what belongs to the chat on screen, so the next one does not show
 * its model, tool count, connectors or costs before its own arrive.
 */
function resetChatState() {
  Object.assign(state, chatDefaults());
}

/** Redraw the panels that show the open chat's own state. */
function renderChatPanels() {
  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
}

/** Forget the connector and model choices made for a chat that has no id yet. */
function dropPendingChoices() {
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
}

async function newChat({ keepFolder = true, notice } = {}) {
  // The switch is made before the first await, so nothing that asks for the
  // chat meanwhile is given (or starts a process for) the one being left.
  const leaving = leaveCurrent();
  state.conversationId = null;
  state.pendingResume = null;
  state.activeSessionId = null;
  state.activeProfileId = null;
  state.newChatGroupId = null;
  resetChatState();
  dropPendingChoices();
  useChatModel();
  const folder = keepFolder ? null : setCwd(state.home);
  clearMessages();
  setBusy(false);
  renderChatPanels();
  renderSessions();
  if (notice) addNotice(notice);
  restoreDraft();
  dom.input.focus();
  await Promise.all([leaving, folder]);
}

/**
 * Leave the open chat: a running one keeps going in the background, an idle
 * one is kept reachable for a while (the "Keep idle chats reachable"
 * setting) or closed.
 */
async function leaveCurrent() {
  chatEpoch += 1;
  if (parkCurrentChat()) return;
  const id = state.conversationId;
  if (!id) return;
  // Detached at once (callers switch chats before awaiting this); its last
  // events while it closes must not land on the chat that opens next.
  state.conversationId = null;
  closing.add(id);
  try {
    await bridge.disposeConversation({ conversationId: id });
  } finally {
    closing.delete(id);
  }
}

/**
 * Moves on every chat switch (new chat, opening a saved or parked one). Work
 * begun for one chat checks it after each await, so a start or a send cannot
 * land in the chat that took its place on screen.
 */
let chatEpoch = 0;
/** Chats being closed by leaveCurrent: their events are dropped. */
const closing = new Set();

/** Open a stored chat: show its history and subsessions, resume on next send. */
async function openSession(session) {
  if (state.conversationId && state.activeSessionId === session.sessionId && state.activeProfileId === session.profileId) return;
  const parked = findView((v) => v.saved.activeSessionId === session.sessionId && currentProfileId(v.saved) === session.profileId);
  if (parked) return resumeParked(parked);
  // As in newChat: switched before the first await, so a caller asking for
  // the chat meanwhile starts this one, not the one being left.
  const leaving = leaveCurrent();
  const epoch = chatEpoch;
  resetChatState();
  clearMessages();
  clearBanner();
  setBusy(false);
  renderChatPanels();

  state.profileId = session.profileId;
  state.activeProfileId = session.profileId;
  state.activeSessionId = session.sessionId;
  state.pendingResume = session.sessionId;
  state.lastActivity = session.lastModified || null;
  loadChatCost(session.profileId, session.sessionId);
  dropPendingChoices();
  useChatModel();
  restoreDraft();
  // setCwd sets state.cwd before it awaits anything.
  const folder = session.cwd ? setCwd(session.cwd) : null;
  renderProfileSwitch();
  renderSessions();
  await Promise.all([leaving, folder]);
  if (await showSavedHistory(session, epoch)) await attachOpenedSession(session, epoch);
}

/** Draw a stored chat's history. False when another chat was opened meanwhile or the transcript did not load. */
async function showSavedHistory(session, epoch) {
  // The subagent index must exist before turns render, so Task cards can be
  // marked as subsessions as they are created.
  const [indexResult, transcriptResult] = await Promise.all([
    bridge.getSubagentIndex({ profileId: session.profileId, sessionId: session.sessionId }),
    bridge.getTranscript({ profileId: session.profileId, sessionId: session.sessionId }),
  ]);
  // Another chat was opened while this one loaded: its screen is not ours to fill.
  if (epoch !== chatEpoch) return false;
  state.agentIndex = indexResult.ok ? indexResult.index : [];
  if (!transcriptResult.ok) {
    showBanner(transcriptResult.error, transcriptResult.remedy);
    return false;
  }

  renderTurns(transcriptResult.turns, MAIN_LANE);
  attachKnownSubsessions();
  renderOrphanSubsessions();

  const subCount = state.agentIndex.length;
  addNotice(
    `End of saved history${subCount ? ` · ${plural(subCount, 'subagent')}` : ''} — send a message to continue.`,
  );
  autoScroll(true);
  pinToBottom();
  dom.input.focus();
  return true;
}

/**
 * Attach an opened chat to its session now rather than on the first send.
 * Resuming only replays the transcript — it costs no tokens — but it is what
 * makes the model, tool count, connectors and context usage real instead of blank.
 */
async function attachOpenedSession(session, epoch) {
  if ((await ensureConversation()) && epoch === chatEpoch) {
    refreshContextUsage('summary');
    refreshConnectors();
    renderStatusLine();
  }
  // The tool list only reaches the live stream at the start of a turn, so until
  // one runs take the count from what this session last recorded.
  if (epoch === chatEpoch && state.toolCount == null) {
    const tools = await bridge.getToolCount({ profileId: session.profileId, sessionId: session.sessionId });
    if (tools.ok && tools.count && state.toolCount == null && epoch === chatEpoch) {
      state.toolCount = tools.count;
      renderStatusLine();
    }
  }
}

/**
 * Attach the open chat to a Claude Code process, starting one if needed.
 * Callers that arrive while a start is under way share it: two at once used
 * to start two processes for one chat, and one of them ran on unseen. A
 * start is shared only by the chat it began for (same switch, same chat): one
 * that finishes after you moved to another chat is stopped again, never
 * handed to the chat now on screen.
 */
let starting = null; // { epoch, key, promise }
/** Events from unknown chats while a start is in flight: the starting chat's are shown once its id is known. */
const startNotices = [];
function ensureConversation() {
  if (state.conversationId) return Promise.resolve(true);
  const forChat = () => `${state.profileId}:${state.activeSessionId || ''}:${state.pendingResume || ''}`;
  const wanted = forChat();
  const epoch = chatEpoch;
  if (starting && starting.epoch === epoch && starting.key === wanted) return starting.promise;
  const stillHere = () => epoch === chatEpoch && forChat() === wanted;
  const promise = (async () => {
    const result = await bridge.startConversation({
      profileId: state.profileId,
      cwd: state.cwd,
      resume: state.pendingResume || undefined,
      permissionMode: state.permissionMode,
      model: state.chosenModel || undefined,
      effort: state.effort || undefined,
      outputStyle: state.chatModels[choiceKey()]?.outputStyle || undefined,
      // Switched off before the first turn, so it starts with the right tool list.
      mcpOff: [...offSet()],
      // Tools this chat turned on; kept for its life so its cached prompt stays the same.
      allowTools: state.activeSessionId ? state.chatTools[chatKey()] || [] : [],
    });
    if (!result.ok) {
      if (stillHere()) showBanner(result.error, result.remedy);
      return false;
    }
    if (!stillHere() || state.conversationId) {
      bridge.disposeConversation({ conversationId: result.conversationId });
      return stillHere() && Boolean(state.conversationId);
    }
    state.conversationId = result.conversationId;
    state.activeProfileId = state.profileId;
    // Notices it sent while starting, before its id was known here.
    for (const event of startNotices.splice(0)) if (event.conversationId === result.conversationId) handleConversationEvent(event);
    if (result.cwd && result.cwd !== state.cwd) {
      await setCwd(result.cwd);
      // Left meanwhile: the chat now on screen keeps its own resume target and banner.
      if (!stillHere()) return false;
    }
    state.pendingResume = null;
    clearBanner();
    loadCommands();
    return true;
  })().finally(() => {
    if (starting?.promise === promise) {
      starting = null;
      startNotices.length = 0;
    }
  });
  starting = { epoch, key: wanted, promise };
  return promise;
}

/* ------------------------------ sub-chats ------------------------------ */

/**
 * Claude proposes moving separate work into a chat of its own. Its tool call
 * waits for this card. Start tells Claude the work moved, then opens the new
 * chat with the brief as its first message, nested under this one; this chat
 * keeps going in the background.
 */
function addSubChatProposal(event) {
  sealStream(MAIN_LANE);
  const conversationId = state.conversationId;
  const parentKey = chatKey();
  const card = node('div', 'permission sub-chat-card');
  card.dataset.requestId = event.requestId;
  const head = node('div', 'permission-title');
  head.textContent = 'Claude suggests doing this in a sub-chat';
  const title = node('input', 'sub-chat-title');
  title.value = event.title || 'Sub-chat';
  title.setAttribute('aria-label', 'Sub-chat title');
  const brief = node('textarea', 'sub-chat-brief');
  brief.value = event.brief || '';
  brief.rows = Math.min(12, Math.max(4, brief.value.split('\n').length + 1));
  brief.setAttribute('aria-label', 'First message of the sub-chat');
  const hint = node('div', 'permission-outcome');
  hint.textContent = 'It opens as a new chat under this one, with this brief as its first message, and does not see this chat\'s history. Edit either before starting.';
  const actions = node('div', 'permission-actions');
  const start = node('button', 'btn btn-accent btn-sm');
  start.textContent = 'Start sub-chat';
  const here = node('button', 'btn btn-sm');
  here.textContent = 'Keep here';
  actions.append(here, start);
  card.append(head, title, brief, hint, actions);

  const answer = async (choice) => {
    const t = title.value.trim() || 'Sub-chat';
    const b = brief.value.trim();
    if (choice === 'start' && !b) return brief.focus();
    start.disabled = here.disabled = true;
    const r = await bridge.respondToSubChat({ conversationId, requestId: event.requestId, choice, title: t });
    if (!r.ok) return settleSubChatCard(card, 'This suggestion expired: Claude is no longer waiting for it.');
    if (choice === 'here') return settleSubChatCard(card, 'Kept in this chat.');
    settleSubChatCard(card, `Started as a sub-chat: ${t}`, true);
    await startSubChat({ title: t, brief: b, parentKey, card });
  };
  start.addEventListener('click', () => answer('start'));
  here.addEventListener('click', () => answer('here'));

  appendTurn(MAIN_LANE, card);
  autoScroll(true);
}

/** Replace a sub-chat card's form with its outcome; a started one gets an Open button. */
function settleSubChatCard(card, text, started = false) {
  if (!card || !settleCard(card, card.querySelectorAll('input, textarea, .permission-actions, .permission-outcome'), text) || !started) return;
  card.classList.add('started');
  const open = node('button', 'btn btn-sm');
  open.textContent = 'Open sub-chat';
  open.addEventListener('click', () => openSubChat(card));
  card.appendChild(open);
}

/** A proposal Claude Code withdrew (a stop, or the chat closed). */
function dismissSubChatCard(requestId) {
  const card = [...dom.messages.querySelectorAll('.sub-chat-card')].find((c) => c.dataset.requestId === requestId);
  settleSubChatCard(card, 'No longer waiting: the reply stopped before a choice.');
}

async function startSubChat({ title, brief, parentKey, card }) {
  await newChat({ keepFolder: true });
  // Filed under its parent once the new chat has an id (the init event).
  state.subChatParent = { parentKey, title, card };
  dom.input.value = brief;
  resizeInput();
  await send();
  if (state.conversationId) card.dataset.childConversation = state.conversationId;
}

/** Record a started sub-chat under its parent and give it the proposed title. */
function linkSubChat(childKey, link) {
  if (!link?.parentKey || link.parentKey === 'new' || childKey === link.parentKey) return;
  state.forks[childKey] = link.parentKey;
  bridge.setPrefs({ forks: state.forks });
  if (link.card) link.card.dataset.childKey = childKey;
  const ids = { ...parseKey(childKey), title: link.title };
  // The new chat's transcript is written a moment after its id arrives, and a rename before that fails.
  const rename = async (tries) => {
    const r = await bridge.renameSession(ids);
    if (r.ok) return refreshSessions();
    if (tries > 1) setTimeout(() => rename(tries - 1), 2000);
  };
  setTimeout(() => rename(15), 1000);
}

/** Go to a started sub-chat: running ones are parked views, finished ones are saved chats. */
function openSubChat(card) {
  const conv = card.dataset.childConversation;
  if (conv && conv === state.conversationId) return;
  const view = conv ? state.views.get(conv) : null;
  if (view) return resumeParked(view);
  const session = card.dataset.childKey ? state.sessionsByKey.get(card.dataset.childKey) : null;
  if (session) return openSession(session);
  showBanner('That sub-chat is not in the list yet.', 'Wait a moment for its first reply, then try again.');
}
