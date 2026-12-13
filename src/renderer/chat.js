'use strict';
/* Conversation control: new/open chat, sending, background chats, archive, worktrees, drafts, attachments. */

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
    ? `Working… Enter queues a message · ${shortcutLabel('interrupt') ? `${shortcutLabel('interrupt')} to stop` : 'Stop button to stop'}`
    : 'Enter to send · Shift+Enter for a new line';
  if (!busy) state.queuedCount = 0;
  renderStatusLine();
}

async function newChat({ keepFolder = true, notice } = {}) {
  await leaveCurrent();
  state.conversationId = null;
  state.pendingResume = null;
  state.activeSessionId = null;
  state.activeProfileId = null;
  state.outputs = [];
  state.bgTasks = [];
  state.contextUsage = null;
  state.connectors = [];
  state.totalCost = 0;
  state.chatSpend = null;
  state.lastActivity = null;
  state.chatBase = null;
  state.tasks = new Map();
  state.taskCards = new Map();
  state.lastCost = 0;
  state.nudged = false;
  state.subChatParent = null;
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
  useChatModel();
  state.model = null;
  state.toolCount = null;
  if (!keepFolder) await setCwd(state.home);
  clearMessages();
  setBusy(false);
  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
  renderSessions();
  if (notice) addNotice(notice);
  restoreDraft();
  dom.input.focus();
}

/** Open a stored chat: show its history and subsessions, resume on next send. */
/** Leaving a chat mid-reply stops that reply, so ask first. */
/** Leave the open chat: a running one keeps going in the background, an idle one is closed. */
async function leaveCurrent() {
  if (parkCurrentChat()) return;
  if (state.conversationId) {
    await bridge.disposeConversation({ conversationId: state.conversationId });
    state.conversationId = null;
  }
}

async function openSession(session) {
  if (state.conversationId && state.activeSessionId === session.sessionId && state.activeProfileId === session.profileId) return;
  const parked = findView((v) => v.saved.activeSessionId === session.sessionId && (v.saved.activeProfileId || v.saved.profileId) === session.profileId);
  if (parked) return resumeParked(parked);
  await leaveCurrent();
  state.lastCost = 0;
  state.totalCost = 0;
  state.chatSpend = null;
  state.tasks = new Map();
  state.taskCards = new Map();
  state.bgTasks = [];
  state.nudged = false;
  renderSpend();
  renderBackgroundTasks();
  clearMessages();
  clearBanner();
  setBusy(false);
  state.outputs = [];
  renderOutputs();

  state.profileId = session.profileId;
  state.activeProfileId = session.profileId;
  state.activeSessionId = session.sessionId;
  state.pendingResume = session.sessionId;
  state.lastActivity = session.lastModified || null;
  loadChatCost(session.profileId, session.sessionId);
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
  useChatModel();
  restoreDraft();
  if (session.cwd) await setCwd(session.cwd);
  renderProfileSwitch();
  renderSessions();

  // The subagent index must exist before turns render, so Task cards can be
  // marked as subsessions as they are created.
  const [indexResult, transcriptResult] = await Promise.all([
    bridge.getSubagentIndex({ profileId: session.profileId, sessionId: session.sessionId }),
    bridge.getTranscript({ profileId: session.profileId, sessionId: session.sessionId }),
  ]);
  state.agentIndex = indexResult.ok ? indexResult.index : [];
  if (!transcriptResult.ok) return showBanner(transcriptResult.error, transcriptResult.remedy);

  renderTurns(transcriptResult.turns, MAIN_LANE);
  attachKnownSubsessions();
  renderOrphanSubsessions();

  const subCount = state.agentIndex.length;
  addNotice(
    `End of saved history${subCount ? ` · ${subCount} subsession${subCount === 1 ? '' : 's'}` : ''} — send a message to continue.`,
  );
  autoScroll(true);
  pinToBottom();
  dom.input.focus();

  // Attach to the session now rather than on the first send. Resuming only
  // replays the transcript — it costs no tokens — but it is what makes the
  // model, tool count, connectors and context usage real instead of blank.
  if (await ensureConversation()) {
    refreshContextUsage('summary');
    refreshConnectors();
    renderStatusLine();
  }
  // The tool list only reaches the live stream at the start of a turn, so until
  // one runs take the count from what this session last recorded.
  if (state.toolCount == null) {
    const tools = await bridge.getToolCount({ profileId: session.profileId, sessionId: session.sessionId });
    if (tools.ok && tools.count && state.toolCount == null) {
      state.toolCount = tools.count;
      renderStatusLine();
    }
  }
}

/**
 * Attach the open chat to a Claude Code process, starting one if needed.
 * Callers that arrive while a start is under way share it: two at once used
 * to start two processes for one chat, and one of them ran on unseen. A
 * start that finishes after you moved to another chat is stopped again.
 */
let starting = null;
function ensureConversation() {
  if (state.conversationId) return Promise.resolve(true);
  if (starting) return starting;
  const forChat = () => `${state.profileId}:${state.activeSessionId || ''}:${state.pendingResume || ''}`;
  const wanted = forChat();
  starting = (async () => {
    const result = await bridge.startConversation({
      profileId: state.profileId,
      cwd: state.cwd,
      resume: state.pendingResume || undefined,
      permissionMode: state.permissionMode,
      model: state.chosenModel || undefined,
      effort: state.effort || undefined,
      // Switched off before the first turn, so it starts with the right tool list.
      mcpOff: [...offSet()],
      // Tools this chat turned on; kept for its life so its cached prompt stays the same.
      allowTools: state.activeSessionId ? state.chatTools[offKey()] || [] : [],
    });
    if (!result.ok) {
      showBanner(result.error, result.remedy);
      return false;
    }
    if (forChat() !== wanted || state.conversationId) {
      bridge.disposeConversation({ conversationId: result.conversationId });
      return Boolean(state.conversationId);
    }
    state.conversationId = result.conversationId;
    state.activeProfileId = state.profileId;
    if (result.cwd && result.cwd !== state.cwd) await setCwd(result.cwd);
    state.pendingResume = null;
    clearBanner();
    return true;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

/** Context size from which compacting a chat with an expired cache is worth offering. */
const COLD_COMPACT_FROM = 50_000;

/**
 * After a pause longer than the cache lives, the next message re-writes the
 * chat's whole context to the cache whatever happens. Compacting first costs
 * about that much once, and makes every turn after it cheaper, so it is
 * offered then. Resolves true when the message should go ahead as it is.
 */
async function sendAfterColdCheck(text) {
  const used = state.contextUsage?.totalTokens ?? state.contextUsage?.total_tokens ?? 0;
  const type = state.profiles.find((p) => p.id === (state.activeProfileId || state.profileId))?.type;
  if (!state.coldCompact || state.skipColdCheck || state.busy || !state.activeSessionId || used < COLD_COMPACT_FROM
    || !Spend.cacheExpired({ lastActivity: state.lastActivity, providerType: type })) {
    state.skipColdCheck = false;
    return true;
  }
  const idle = Math.round((Date.now() - state.lastActivity) / 60_000);
  const card = node('div', 'notice nudge cold-nudge');
  const say = node('span');
  say.textContent = `This chat was idle ${idle >= 120 ? `${Math.round(idle / 60)} hours` : `${idle} minutes`}, so its cache has expired: `
    + `your next message re-writes all ${formatTokens(used)} tokens of it anyway. Compacting first costs about the same once, and every turn after is cheaper.`;
  const compactFirst = node('button', 'btn btn-sm btn-accent');
  compactFirst.textContent = 'Compact, then send';
  compactFirst.addEventListener('click', async () => {
    card.remove();
    if (!(await ensureConversation())) return;
    await compactChat();
    // Sent while compacting, it is queued and runs as the next turn.
    state.skipColdCheck = true;
    state.skipTopicCheck = true;
    dom.input.value = text;
    send();
  });
  const asIs = node('button', 'btn btn-sm');
  asIs.textContent = 'Send as it is';
  asIs.addEventListener('click', () => {
    card.remove();
    state.skipColdCheck = true;
    dom.input.value = text;
    send();
  });
  card.append(say, compactFirst, asIs);
  appendTurn(MAIN_LANE, card);
  autoScroll(true);
  return false;
}

/**
 * Context size from which a new task is worth a new chat. About 28k of any
 * chat is fixed setup a new chat carries too, so from 40k a chat has enough
 * history of its own that leaving it behind saves on every round trip.
 */
const TOPIC_CHECK_FROM = 40_000;

/**
 * In a long chat, a message that starts an unrelated task would re-send the
 * whole history every turn. Sonnet is asked (about $0.004, a few seconds);
 * if it says new, a card offers a fresh chat. Resolves true
 * when the message should go ahead here.
 */
async function sendHereOrNew(text) {
  const used = state.contextUsage?.totalTokens ?? state.contextUsage?.total_tokens ?? 0;
  // After a push the work is shipped: offer a fresh chat for what comes next, no check needed.
  if (state.topicCheck === 'push' && state.pushed && !state.skipTopicCheck && state.conversationId && used >= PUSH_FRESH_FROM) {
    state.pushed = false;
    return offerNewChat(text, used, `Your work is pushed. This chat holds ${formatTokens(used)} tokens that every turn would re-send; start the next task in a new chat?`
      + ' Claude there will not know what happened here, so add a line of context if it needs it.');
  }
  state.pushed = false;
  if (state.topicCheck === 'off' || state.skipTopicCheck || !state.conversationId || state.busy || used < TOPIC_CHECK_FROM || text.length < 15) {
    state.skipTopicCheck = false;
    return true;
  }
  const recent = [...dom.messages.querySelectorAll('.bubble-user')].slice(-3).map((b) => b.textContent.slice(0, 400)).join('\n---\n');
  const check = bridge.topicCheck({ profileId: state.activeProfileId || state.profileId, title: currentTitle(), recent, next: text });
  const r = await Promise.race([check, new Promise((res) => setTimeout(() => res(null), 6000))]);
  if (r?.ok && r.costUsd) {
    recordSpend(r.costUsd, null, { kind: 'topic' });
    renderSpend();
  }
  if (!r?.ok || r.verdict !== 'new') return true;
  return offerNewChat(text, used, `This looks like a new task. This chat holds ${formatTokens(used)} tokens that every turn would re-send; a new chat starts small.`);
}

/** Context size from which a push makes a new chat worth offering. */
const PUSH_FRESH_FROM = 30_000;

/** The card offering a new chat for this message, or to keep it here. Resolves false: the message waits for the choice. */
function offerNewChat(text, used, message) {
  const card = node('div', 'notice nudge topic-nudge');
  const say = node('span');
  say.textContent = message;
  const fresh = node('button', 'btn btn-sm btn-accent');
  fresh.textContent = 'Start a new chat';
  fresh.addEventListener('click', async () => {
    card.remove();
    await newChat({ keepFolder: true });
    dom.input.value = text;
    send();
  });
  const here = node('button', 'btn btn-sm');
  here.textContent = 'Keep it here';
  here.addEventListener('click', () => {
    card.remove();
    state.skipTopicCheck = true;
    dom.input.value = text;
    send();
  });
  card.append(say, fresh, here);
  appendTurn(MAIN_LANE, card);
  autoScroll(true);
  return false;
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
  const parentKey = offKey();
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
  actions.append(start, here);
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
  if (!card || card.classList.contains('resolved')) return;
  card.classList.add('resolved');
  for (const el of card.querySelectorAll('input, textarea, .permission-actions, .permission-outcome')) el.remove();
  const outcome = node('div', 'permission-outcome');
  outcome.textContent = text;
  card.appendChild(outcome);
  if (!started) return;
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
  const cut = childKey.lastIndexOf(':');
  const ids = { profileId: childKey.slice(0, cut), sessionId: childKey.slice(cut + 1), title: link.title };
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

/**
 * One send at a time. The checks before a send can take a few seconds, and
 * a second Enter meanwhile used to send the same message again, queued.
 */
let sending = false;
async function send() {
  if (sending) return;
  const text = dom.input.value.trim();
  if (!text && !state.attachments.length) return;
  sending = true;
  // The box is locked while the checks run, so it is plain the message is on its way.
  dom.input.readOnly = true;
  dom.input.classList.add('sending');
  try {
    if (!(await sendAfterColdCheck(text))) return;
    if (!(await sendHereOrNew(text))) return;
    await sendNow(text);
  } finally {
    sending = false;
    dom.input.readOnly = false;
    dom.input.classList.remove('sending');
  }
}

async function sendNow(text) {
  if (!(await ensureConversation())) return;
  // While Claude works, a message is queued: the CLI runs it as the next turn.
  const queued = state.busy;

  const result = await bridge.sendMessage({
    conversationId: state.conversationId,
    text,
    attachments: state.attachments.slice(),
  });
  // Show the message only once it is really on its way, so a failed send
  // leaves the text in the box instead of a bubble that went nowhere.
  if (!result.ok) return showBanner(result.error, result.remedy);
  addUserMessage(text || `(${state.attachments.length} attachment(s))`, MAIN_LANE);
  if (queued) {
    state.queuedCount += 1;
    const bubble = dom.messages.lastElementChild?.querySelector('.bubble-user');
    if (bubble) markQueued(bubble, result.uuid);
  } else {
    startTurnGroup(MAIN_LANE);
  }
  saveDraft('');

  dom.input.value = '';
  resizeInput();
  state.attachments = [];
  renderAttachments();
  setBusy(true);
  autoScroll(true);
}

/* --------------------------- background chats --------------------------- */

// Everything that belongs to one open chat. Parking a chat moves these, and
// its transcript nodes, aside; returning to it puts them back and replays
// whatever arrived meanwhile through the normal event handler.
const VIEW_FIELDS = [
  'conversationId', 'activeSessionId', 'activeProfileId', 'profileId', 'cwd', 'pendingResume',
  'lanes', 'toolIndex', 'subsessions', 'pendingTasks', 'orphanCards', 'agentIndex',
  'busy', 'queuedCount', 'totalCost', 'lastCost', 'model', 'toolCount', 'contextUsage',
  'connectors', 'outputs', 'bgTasks', 'tasks', 'taskCards', 'pushed', 'nudged', 'stopping', 'permissionMode', 'models', 'modelsFor', 'chatSpend', 'lastActivity', 'chatBase',
  'chosenModel', 'effort', 'subChatParent',
];

const findView = (test) => [...state.views.values()].find(test) || null;

function currentTitle() {
  const s = state.sessionsByKey.get(`${state.activeProfileId || state.profileId}:${state.activeSessionId}`);
  return s?.title || dom.messages.querySelector('.bubble-user')?.textContent?.slice(0, 60) || 'New chat';
}

/** Move a running chat aside so the window can show another. Returns false when idle. */
function parkCurrentChat() {
  // Background subagents die with the chat's process, so a chat that still
  // has some keeps running in the background like a busy one.
  if (!state.conversationId || !(state.busy || state.bgTasks?.length)) return false;
  const view = { saved: {}, buffered: [], status: 'working', title: currentTitle(), since: Date.now() };
  for (const field of VIEW_FIELDS) view.saved[field] = state[field];
  // A chat sent before its id arrived keeps its unsaved choices with it,
  // for its init event to file under the right key when it is replayed.
  view.pendingChoices = { off: state.mcpOff.pending, model: state.chatModels.pending };
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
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
  updateBadge();
  return true;
}

/** Return to a parked chat: its transcript, its panels, then what it did meanwhile. */
async function resumeParked(view) {
  await leaveCurrent();
  clearMessages();
  dom.emptyState.hidden = true;
  for (const n of view.nodes) dom.messages.appendChild(n);
  for (const field of VIEW_FIELDS) state[field] = view.saved[field];
  state.views.delete(view.saved.conversationId);
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
  if (view.pendingChoices?.off) state.mcpOff.pending = view.pendingChoices.off;
  if (view.pendingChoices?.model) state.chatModels.pending = view.pendingChoices.model;
  dom.permissionMode.value = state.permissionMode;
  if (state.cwd) await setCwd(state.cwd);
  setBusy(state.busy);
  state.replayingBuffer = true;
  try {
    for (const event of view.buffered) handleConversationEvent(event);
  } finally {
    state.replayingBuffer = false;
  }
  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
  renderModelPicker();
  renderProfileSwitch();
  restoreDraft();
  updateBadge();
  renderSessions();
  autoScroll(true);
  pinToBottom(600);
}

/** An event for a chat that is not on screen: keep it, and say if it needs you. */
function bufferEvent(view, event) {
  view.buffered.push(event);
  const s = view.saved;
  if (event.kind === 'init') {
    if (!s.activeSessionId && s.subChatParent) {
      linkSubChat(`${s.activeProfileId || s.profileId}:${event.sessionId}`, s.subChatParent);
      s.subChatParent = null;
    }
    s.activeSessionId = event.sessionId;
  }
  if (event.kind === 'permission-request' || event.kind === 'sub-chat-proposal') {
    view.status = 'needs-you';
    notify('Claude needs your OK', `${view.title}: ${event.kind === 'sub-chat-proposal' ? 'start a sub-chat?' : event.toolName}`, view);
  } else if (event.kind === 'turn-end') {
    if (typeof event.costUsd === 'number') {
      const turnCost = Math.max(0, event.costUsd - (s.lastCost || 0));
      s.lastCost = event.costUsd;
      s.totalCost = event.lifetimeCostUsd ?? event.costUsd;
      recordSpend(turnCost, event.usage, {
        kind: 'chat', model: s.model, chatKey: `${s.activeProfileId || s.profileId}:${s.activeSessionId}`, title: view.title, view: s,
      });
      renderSpend();
      event.spent = true;
    }
    if (s.queuedCount > 0) {
      s.queuedCount -= 1;
    } else {
      view.status = event.isError ? 'error' : 'done';
      s.busy = false;
      notify(event.isError ? 'Reply stopped with an error' : 'Reply finished', view.title, view);
    }
  } else if (event.kind === 'error' || event.kind === 'closed') {
    view.status = event.kind === 'error' ? 'error' : view.status === 'working' ? 'done' : view.status;
    s.busy = false;
  }
  updateBadge();
  renderSessions();
}

function routeConversationEvent(event) {
  if (state.conversationId && event.conversationId === state.conversationId) return handleConversationEvent(event);
  const view = state.views.get(event.conversationId);
  if (view) return bufferEvent(view, event);
  // Nothing on screen yet: notices sent while a chat is starting.
  if (!state.conversationId) handleConversationEvent(event);
}

const VIEW_STATUS = {
  working: 'Working…',
  'needs-you': 'Needs your OK',
  done: 'Finished',
  error: 'Stopped with an error',
};

/** The sidebar's "In the background" rows, above everything else. */
function renderBackgroundChats() {
  if (!state.views.size) return;
  sectionHeader('In the background');
  for (const view of state.views.values()) {
    const row = node('button', `bg-chat ${view.status}`);
    const dot = node('span', 'bg-dot');
    const title = node('span', 'bg-title');
    title.textContent = view.title;
    const status = node('span', 'bg-status');
    status.textContent = VIEW_STATUS[view.status] || view.status;
    const close = node('span', 'bg-close');
    close.textContent = '✕';
    close.title = view.status === 'working' ? 'Stop and close this chat' : 'Close this chat';
    close.setAttribute('role', 'button');
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeParked(view);
    });
    row.append(dot, title, close, status);
    row.title = `${view.title}\n${status.textContent} · started ${relativeTime(view.since)}`;
    row.addEventListener('click', () => resumeParked(view));
    dom.sessionList.appendChild(row);
  }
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
  state.views.delete(view.saved.conversationId);
  view.nodes = [];
  view.buffered = [];
  await bridge.disposeConversation({ conversationId: view.saved.conversationId });
  updateBadge();
  renderSessions();
}

/** Dock badge: background chats that finished or need you. */
function updateBadge() {
  const waiting = [...state.views.values()].filter((v) => v.status !== 'working').length;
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

/* ---------------------------- compressed archive ---------------------------- */

const bytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

async function refreshCompressed() {
  const r = await bridge.listCompressed();
  state.compressed = r.ok ? r.items : [];
}

/**
 * Compress chats you are done with: their transcripts shrink to about a third
 * and they leave Claude Code's and Claude Desktop's lists until restored.
 */
async function compressSessions(list, { confirm = true } = {}) {
  const items = list.filter((s) => !(state.activeSessionId === s.sessionId && state.conversationId));
  if (!items.length) return showBanner('Nothing to compress.', list.length ? 'Close the open chat first.' : 'Archive some chats first.');
  const size = items.reduce((n, s) => n + (s.fileSize || 0), 0);
  const ok = !confirm || await askConfirm(
    `Compress ${items.length} chat${items.length === 1 ? '' : 's'}?`,
    `Their transcripts${size ? ` (about ${bytes(size)})` : ''} are gzipped in place to roughly a third. They disappear from Claude Code and Claude Desktop until you restore them from Archived → Compressed. Each file is checked before its original is removed.`,
    'Compress',
  );
  if (!ok) return;
  showBanner(`Compressing ${items.length} chat${items.length === 1 ? '' : 's'}…`, null, { info: true });
  const r = await bridge.compressChats({
    items: items.map((s) => ({ profileId: s.profileId, sessionId: s.sessionId, title: s.title, cwd: s.cwd, lastModified: s.lastModified })),
  });
  state.compressed = r.items || [];
  const done = r.results.filter((x) => x.ok);
  const failed = r.results.filter((x) => !x.ok);
  const saved = done.reduce((n, x) => n + (x.before - x.after), 0);
  const summary = `Compressed ${done.length} chat${done.length === 1 ? '' : 's'}, freeing ${bytes(saved)}.`;
  if (failed.length) showBanner(summary, `${failed.length} not compressed: ${failed[0].error}`);
  else showResult(summary, 'Find them under Archived → Compressed.');
  state.sidebarSig = '';
  refreshSessions();
}

async function restoreCompressed(item) {
  showBanner(`Restoring "${item.title}"…`, null, { info: true });
  const r = await bridge.restoreChat({ key: item.key });
  if (!r.ok) return showBanner(r.error, r.remedy);
  clearBanner();
  state.compressed = r.items || [];
  state.sidebarSig = '';
  await refreshSessions();
  const session = state.sessionsByKey.get(item.key);
  if (session) openSession(session);
}

function renderCompressed() {
  if (!state.compressed.length) return;
  const saved = state.compressed.reduce((n, c) => n + (c.before - c.after), 0);
  sectionHeader(`Compressed · ${bytes(saved)} saved`);
  for (const item of [...state.compressed].sort((a, b) => b.lastModified - a.lastModified)) {
    const row = node('button', 'compressed-row');
    const title = node('span', 'bg-title');
    title.textContent = item.title;
    const meta = node('span', 'bg-status');
    meta.textContent = `${bytes(item.after)} · was ${bytes(item.before)} · click to restore`;
    row.append(title, meta);
    row.title = `${item.title}\n${tilde(item.cwd || '')}`;
    row.addEventListener('click', () => restoreCompressed(item));
    dom.sessionList.appendChild(row);
  }
}

/* --------------------------------- worktrees --------------------------------- */

/**
 * Worktrees chats left behind, grouped by repo. Safe ones (nothing uncommitted,
 * nothing unpushed, no chat running in them) are ticked; the rest say why not.
 */
async function openWorktrees() {
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet worktrees-sheet');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());
  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Clean up worktrees';
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.addEventListener('click', close);
  head.append(h, x);
  const sub = node('p', 'muted small');
  sub.textContent = 'Scanning the repos your chats used…';
  sheet.append(head, sub);

  const data = await bridge.scanWorktrees();
  if (!data.ok) return (sub.textContent = data.error);
  const removable = data.items.filter((i) => i.action !== 'keep');
  sub.textContent = data.items.length
    ? `${data.items.length} worktree${data.items.length === 1 ? '' : 's'} in ${data.repos} repo${data.repos === 1 ? '' : 's'}. ${removable.length} can go safely, freeing about ${bytes(data.removableBytes)}. Only clean worktrees whose commits are all on a remote are offered.`
    : 'No worktrees besides your main checkouts. Nothing to clean.';

  const picked = new Set(removable);
  const list = node('div', 'wt-list');
  const byRepo = new Map();
  for (const item of data.items) {
    if (!byRepo.has(item.repo)) byRepo.set(item.repo, []);
    byRepo.get(item.repo).push(item);
  }
  for (const [repo, items] of byRepo) {
    const label = node('div', 'session-group');
    label.textContent = tilde(repo);
    list.appendChild(label);
    for (const item of items.sort((a, b) => (a.action === 'keep') - (b.action === 'keep') || (b.size || 0) - (a.size || 0))) {
      const row = node('label', `wt-row ${item.action}`);
      const box = node('input');
      box.type = 'checkbox';
      box.checked = picked.has(item);
      box.disabled = item.action === 'keep';
      box.addEventListener('change', () => {
        if (box.checked) picked.add(item);
        else picked.delete(item);
        update();
      });
      const name = node('span', 'wt-name');
      name.textContent = worktreeNameOf(item.path) || tilde(item.path);
      const meta = node('span', 'wt-meta');
      const bits = [item.branch || (item.detached ? 'detached' : ''), item.size ? bytes(item.size) : '', item.action === 'prune' ? 'folder already gone' : ''];
      if (item.chats.length) bits.push(`${item.chats.length} chat${item.chats.length === 1 ? '' : 's'}: ${item.chats[0].title}`);
      meta.textContent = bits.filter(Boolean).join(' · ');
      const why = node('span', 'wt-why');
      why.textContent = item.reasons.join(', ');
      row.append(box, name, meta, why);
      list.appendChild(row);
    }
  }
  sheet.appendChild(list);

  const actions = node('div', 'pf-actions');
  const branches = node('label', 'wt-branches');
  const bbox = node('input');
  bbox.type = 'checkbox';
  branches.append(bbox, document.createTextNode(' Also delete their branches when merged'));
  const spacer = node('div', 'spacer');
  const go = node('button', 'btn btn-accent btn-sm');
  const update = () => {
    const n = picked.size;
    const size = [...picked].reduce((t, i) => t + (i.size || 0), 0);
    go.textContent = n ? `Remove ${n} (${bytes(size)})` : 'Remove';
    go.disabled = !n;
  };
  update();
  go.addEventListener('click', async () => {
    const items = [...picked];
    const ok = await askConfirm(
      `Remove ${items.length} worktree${items.length === 1 ? '' : 's'}?`,
      'Their folders are deleted with `git worktree remove` (never forced). Each is re-checked for unpushed commits first. Chat history is not touched.',
      'Remove worktrees',
    );
    if (!ok) return;
    go.disabled = true;
    go.textContent = 'Removing…';
    const r = await bridge.removeWorktrees({ items: items.map(({ repo, path, branch }) => ({ repo, path, branch })), deleteBranches: bbox.checked });
    if (!r.ok) return (sub.textContent = r.error);
    const done = r.results.filter((x) => x.ok).length;
    const failed = r.results.filter((x) => !x.ok);
    close();
    const summary = `Removed ${done} worktree${done === 1 ? '' : 's'}.`;
    if (failed.length) showBanner(summary, `${failed.length} kept: ${failed[0].error}`);
    else showResult(summary, 'Their chats keep their history; opening one runs from the nearest folder that still exists.');
  });
  actions.append(branches, spacer, go);
  sheet.appendChild(actions);
}

/* ------------------------------- drafts ------------------------------- */

// What you were typing, per chat, so opening another chat and coming back
// does not lose it. Kept in localStorage: small, local, survives a restart.
const DRAFTS_KEY = 'ccd-drafts';
const draftKey = () => (state.activeSessionId ? `${state.activeProfileId || state.profileId}:${state.activeSessionId}` : 'new');

function readDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveDraft(text, key = draftKey()) {
  const drafts = readDrafts();
  if (text && text.trim()) drafts[key] = text;
  else delete drafts[key];
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
}

function restoreDraft() {
  dom.input.value = readDrafts()[draftKey()] || '';
  resizeInput();
}

/* ---------------------------- attachments ---------------------------- */

function renderAttachments() {
  dom.attachments.innerHTML = '';
  dom.attachments.hidden = !state.attachments.length;
  state.attachments.forEach((file, index) => {
    const chip = node('span', 'attachment');
    const label = node('span');
    label.textContent = baseName(file);
    label.title = file;
    const remove = node('button');
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      state.attachments.splice(index, 1);
      renderAttachments();
    });
    chip.append(label, remove);
    dom.attachments.appendChild(chip);
  });
}

function addAttachments(paths) {
  for (const p of paths) if (p && !state.attachments.includes(p)) state.attachments.push(p);
  renderAttachments();
}
