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

async function newChat({ keepFolder = true, notice } = {}) {
  // The switch is made before the first await, so nothing that asks for the
  // chat meanwhile is given (or starts a process for) the one being left.
  const leaving = leaveCurrent();
  state.conversationId = null;
  state.pendingResume = null;
  state.activeSessionId = null;
  state.activeProfileId = null;
  resetChatState();
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
  useChatModel();
  const folder = keepFolder ? null : setCwd(state.home);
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
  renderSpend();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  clearMessages();
  clearBanner();
  setBusy(false);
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
  // setCwd sets state.cwd before it awaits anything.
  const folder = session.cwd ? setCwd(session.cwd) : null;
  renderProfileSwitch();
  renderSessions();
  await Promise.all([leaving, folder]);

  // The subagent index must exist before turns render, so Task cards can be
  // marked as subsessions as they are created.
  const [indexResult, transcriptResult] = await Promise.all([
    bridge.getSubagentIndex({ profileId: session.profileId, sessionId: session.sessionId }),
    bridge.getTranscript({ profileId: session.profileId, sessionId: session.sessionId }),
  ]);
  // Another chat was opened while this one loaded: its screen is not ours to fill.
  if (epoch !== chatEpoch) return;
  state.agentIndex = indexResult.ok ? indexResult.index : [];
  if (!transcriptResult.ok) return showBanner(transcriptResult.error, transcriptResult.remedy);

  renderTurns(transcriptResult.turns, MAIN_LANE);
  attachKnownSubsessions();
  renderOrphanSubsessions();

  const subCount = state.agentIndex.length;
  addNotice(
    `End of saved history${subCount ? ` · ${plural(subCount, 'subsession')}` : ''} — send a message to continue.`,
  );
  autoScroll(true);
  pinToBottom();
  dom.input.focus();

  // Attach to the session now rather than on the first send. Resuming only
  // replays the transcript — it costs no tokens — but it is what makes the
  // model, tool count, connectors and context usage real instead of blank.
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

/** Context size from which compacting a chat with an expired cache is worth offering. */
const COLD_COMPACT_FROM = 50_000;

/**
 * After a pause longer than the cache lives, the next message re-writes the
 * chat's whole context to the cache whatever happens. Compacting first costs
 * about that much once, and makes every turn after it cheaper, so it is
 * offered then. Resolves true when the message should go ahead as it is.
 */
async function sendAfterColdCheck(text) {
  const used = Spend.contextNumbers(state.contextUsage)?.total ?? 0;
  const type = state.profiles.find((p) => p.id === currentProfileId())?.type;
  if (!state.coldCompact || state.skipColdCheck || state.busy || !state.activeSessionId || used < COLD_COMPACT_FROM
    || !Spend.cacheExpired({ lastActivity: state.lastActivity, providerType: type })) {
    state.skipColdCheck = false;
    return true;
  }
  const idle = Math.round((Date.now() - state.lastActivity) / 60_000);
  nudgeCard('cold-nudge', `This chat was idle ${idle >= 120 ? `${Math.round(idle / 60)} hours` : `${idle} minutes`}, so its cache has expired: `
    + `your next message re-writes all ${formatTokens(used)} tokens of it anyway. Compacting first costs about the same once, and every turn after is cheaper.`, [
    {
      label: 'Compact, then send',
      accent: true,
      run: async () => {
        if (!(await ensureConversation())) return;
        await compactChat();
        // Sent while compacting, it is queued and runs as the next turn.
        state.skipColdCheck = true;
        state.skipTopicCheck = true;
        dom.input.value = text;
        send();
      },
    },
    {
      label: 'Send as it is',
      run: () => {
        state.skipColdCheck = true;
        dom.input.value = text;
        send();
      },
    },
  ]);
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
  const used = Spend.contextNumbers(state.contextUsage)?.total ?? 0;
  const canOffer = canOfferNewChat();
  // After a push the work is shipped: offer a fresh chat for what comes next, no check needed.
  if (state.topicCheck === 'push' && state.pushed && !state.skipTopicCheck && canOffer && used >= PUSH_FRESH_FROM) {
    state.pushed = false;
    return offerNewChat(text, used, `Your work is pushed. This chat holds ${formatTokens(used)} tokens that every turn would re-send; start the next task in a new chat?`
      + ' Claude there will not know what happened here, so add a line of context if it needs it.');
  }
  // A message sent while the pushing turn still runs is queued as usual; the
  // offer waits for the first message after that turn ends.
  if (!state.busy) state.pushed = false;
  if (state.topicCheck === 'off' || state.skipTopicCheck || !canOffer || used < TOPIC_CHECK_FROM || text.length < 15) {
    state.skipTopicCheck = false;
    return true;
  }
  const recent = [...dom.messages.querySelectorAll('.bubble-user')].slice(-3).map((b) => b.textContent.slice(0, 400)).join('\n---\n');
  const check = bridge.topicCheck({ profileId: currentProfileId(), title: currentTitle(), recent, next: text });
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

/**
 * A new chat is offered only from a chat that is attached and idle: leaving
 * one mid-turn, with background tasks, or while it starts would park it
 * still working (or hand its start to the new chat).
 */
const canOfferNewChat = () => Boolean(state.conversationId && !state.busy && !state.bgTasks?.length && !starting);

/** The card offering a new chat for this message, or to keep it here. Resolves false: the message waits for the choice. */
function offerNewChat(text, used, message) {
  nudgeCard('topic-nudge', message, [
    {
      label: 'Start a new chat',
      accent: true,
      run: async () => {
        await newChat({ keepFolder: true });
        dom.input.value = text;
        send();
      },
    },
    {
      label: 'Keep it here',
      run: () => {
        state.skipTopicCheck = true;
        dom.input.value = text;
        send();
      },
    },
  ]);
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

/**
 * One send at a time. The checks before a send can take a few seconds, and
 * a second Enter meanwhile used to send the same message again, queued.
 */
let sending = false;
async function send() {
  if (sending) return;
  const text = dom.input.value.trim();
  if (!text && !state.attachments.length) return;
  // Commands that open a terminal screen in Claude Code are answered here instead.
  const command = Commands.appCommandFor(text);
  if (command) {
    dom.input.value = '';
    resizeInput();
    saveDraft('');
    return runAppCommand(command);
  }
  sending = true;
  // Taken before the checks: switching chats while they run must not send this into the next one.
  const epoch = chatEpoch;
  // The box is locked while the checks run, so it is plain the message is on its way.
  dom.input.readOnly = true;
  dom.input.classList.add('sending');
  try {
    if (!(await sendAfterColdCheck(text))) return;
    if (epoch !== chatEpoch) return keepUnsent(text);
    if (!(await sendHereOrNew(text))) return;
    await sendNow(text, epoch);
  } finally {
    sending = false;
    dom.input.readOnly = false;
    dom.input.classList.remove('sending');
  }
}

/** Run a command from `Commands.APP_COMMANDS` with the app's own UI. */
async function runAppCommand({ action, args }) {
  switch (action) {
    case 'new-chat':
      return newChat({ keepFolder: true });
    case 'compact':
      // Through compactChat, so the app's summary steering is kept.
      if (!state.activeSessionId && !state.conversationId) return showResult('Nothing to compact yet.');
      if (!(await ensureConversation())) return;
      if (state.busy) return showResult('Claude is still working.', 'Compact once the reply has finished.');
      return compactChat(args);
    case 'connectors':
      if (typeof openConnectorsSheet === 'function') return openConnectorsSheet();
      return revealPanelSection(dom.connectors);
    case 'model':
      return openModelPicker(args);
    case 'context':
      revealPanelSection(dom.ctxList);
      return refreshContextUsage('detail');
    case 'spend':
      revealPanelSection(dom.spend);
      return renderSpend();
    case 'providers':
      return openProviders(state.profileId);
    default:
      return undefined;
  }
}

/** Show the info panel if hidden, and bring the section holding `target` into view. */
function revealPanelSection(target) {
  if (dom.app.classList.contains('panel-hidden')) togglePanel();
  const section = target?.closest('.panel-section');
  if (!section) return;
  section.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  section.classList.remove('panel-flash');
  void section.offsetWidth;
  section.classList.add('panel-flash');
}

/** `/model`: pick the model named after it, or open the composer's model picker. */
function openModelPicker(args = '') {
  const select = dom.modelSelect;
  const want = String(args || '').trim().toLowerCase();
  if (want) {
    const options = [...select.options].filter((o) => o.value);
    const hit = options.find((o) => o.value.toLowerCase() === want)
      || options.find((o) => o.textContent.toLowerCase().startsWith(want));
    if (hit) {
      select.value = hit.value;
      return chooseModel({ model: hit.value });
    }
  }
  loadModels();
  select.focus();
  try {
    select.showPicker();
  } catch {
    /* no picker without a user gesture: focused, it opens with Space or ↓ */
  }
}

async function sendNow(text, epoch = chatEpoch) {
  const attached = await ensureConversation();
  // You switched chats while this one was starting: the message is not sent
  // anywhere, least of all into the chat now on screen.
  if (epoch !== chatEpoch) return keepUnsent(text);
  if (!attached) return;
  // While Claude works, a message is queued: the CLI runs it as the next turn.
  const queued = state.busy;

  const result = await bridge.sendMessage({
    conversationId: state.conversationId,
    text,
    attachments: state.attachments.slice(),
  });
  // Switched away during the send itself: it went to the chat you left, and
  // the screen, box and attachments now belong to another.
  if (epoch !== chatEpoch) return;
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

/** A message whose chat was switched away while it started: back in the box (if empty), with a word why. */
function keepUnsent(text) {
  if (text && !dom.input.value.trim()) {
    dom.input.value = text;
    resizeInput();
  }
  addNotice('Not sent: you switched chats while that one was starting. Send it again here if it belongs here.');
}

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
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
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
  if (view.kept) {
    armIdleExpiry(view);
  }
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
  state.views.delete(view.saved.conversationId);
  delete state.mcpOff.pending;
  delete state.chatModels.pending;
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
  // Stamp the arrival time so replay (e.g. a compaction card's timer) measures from now, not from the switch back.
  if (event.at == null) event.at = Date.now();
  view.buffered.push(event);
  const s = view.saved;
  // While another session's message is held, the chat shows 'needs-you' over
  // its own status (view.underHold): the logic below runs on that own status.
  if (view.holds?.size) view.status = view.underHold ?? view.status;
  // Apply usage limits now; handleRateLimit marks the event so the replay skips it.
  if (event.kind === 'rate-limit') handleRateLimit(event, currentProfileId(s));
  if (event.kind === 'init') {
    if (!s.activeSessionId && s.subChatParent) {
      linkSubChat(sessionKey(currentProfileId(s), event.sessionId), s.subChatParent);
      s.subChatParent = null;
    }
    s.activeSessionId = event.sessionId;
  }
  // Kept now so an idle chat's countdown knows; the replay sets the same list again.
  if (event.kind === 'background-tasks') {
    s.bgTasks = event.tasks || [];
    // Parked only for its background tasks, and they ended with no turn
    // running: it is not working any more, so it leaves "Working…".
    if (!s.bgTasks.length && !s.busy && view.status === 'working') {
      view.status = 'done';
      armFinishedExpiry(view);
      notify('Background tasks finished', view.title, view);
    }
  }
  if (event.kind === 'closed' && view.status === 'idle') {
    // A kept chat's CLI ended on its own: nothing left to keep.
    dropIdleView(view);
    updateBadge();
    renderSessions();
    return;
  }
  if (event.kind === 'turn-start' || event.kind === 'peer-message') {
    // Another session messaged it: it works in the background now. Busy stays
    // as it was, so the replay's peer-message opens the turn on screen.
    if (view.status !== 'needs-you') view.status = 'working';
    clearTimeout(view.expiry);
    view.expiry = null;
  } else if (event.kind === 'permission-request' || event.kind === 'sub-chat-proposal') {
    view.status = 'needs-you';
    notify('Claude needs your OK', `${view.title}: ${event.kind === 'sub-chat-proposal' ? 'start a sub-chat?' : event.toolName}`, view);
  } else if (event.kind === 'turn-end') {
    applyTurnCost(s, event, view.title);
    if (s.queuedCount > 0) {
      s.queuedCount -= 1;
    } else {
      // A kept chat another session woke ends like any parked chat: listed
      // as finished, badged and notified, then closed by the keep-idle time.
      view.status = event.isError ? 'error' : 'done';
      s.busy = false;
      if (view.status === 'done') armFinishedExpiry(view);
      notify(event.isError ? 'Reply stopped with an error' : 'Reply finished', view.title, view);
    }
  } else if (event.kind === 'error' || event.kind === 'closed') {
    view.status = event.kind === 'error' ? 'error' : view.status === 'working' ? 'done' : view.status;
    s.busy = false;
  }
  // Held messages: 'peer-hold' comes again for the same holdId when its cause changes.
  if (event.kind === 'closed') view.holds?.clear();
  if (event.kind === 'peer-hold') {
    view.holds ??= new Set();
    if (!view.holds.has(event.holdId)) {
      view.holds.add(event.holdId);
      notify('Claude needs your OK', `${view.title}: deliver a message from ${event.name || 'another session'}?`, view);
    }
  } else if (event.kind === 'peer-hold-settled' && view.holds?.delete(event.holdId) && !view.holds.size) {
    // The last hold settled on a kept idle or finished chat: its countdown starts afresh.
    if (view.status === 'idle') armIdleExpiry(view);
    else if (view.status === 'done') armFinishedExpiry(view);
  }
  if (view.holds?.size) {
    // A kept chat is not closed while a message waits for the person.
    view.underHold = view.status;
    view.status = 'needs-you';
    clearTimeout(view.expiry);
    view.expiry = null;
  }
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

/* ---------------------------- compressed archive ---------------------------- */

async function refreshCompressed() {
  const r = await bridge.listCompressed();
  state.compressed = r.ok ? r.items : [];
}

/**
 * Compress chats you are done with: their transcripts shrink to about a third
 * and they leave Claude Code's and Claude Desktop's lists until restored.
 */
/**
 * Keys of chats whose Claude Code process is mid-turn (or running background
 * subagents) and so still writing to its transcript: parked ones and the one
 * on screen.
 */
function workingSessionKeys() {
  const keys = new Set();
  for (const view of state.views.values()) {
    const running = view.status === 'working' || view.status === 'needs-you' || view.saved.busy || view.saved.bgTasks?.length;
    if (running && view.saved.activeSessionId) keys.add(sessionKey(currentProfileId(view.saved), view.saved.activeSessionId));
  }
  if (state.conversationId && state.activeSessionId && (state.busy || state.bgTasks?.length)) {
    keys.add(sessionKey(currentProfileId(state), state.activeSessionId));
  }
  return keys;
}

async function compressSessions(list, { confirm = true } = {}) {
  // A working chat's CLI keeps writing to the transcript being gzipped: leave it
  // archived but uncompressed, and never stop it.
  const working = workingSessionKeys();
  const skipped = list.filter((s) => working.has(sessionKey(s.profileId, s.sessionId)));
  const skipNote = skipped.length
    ? `Not compressed, still working: ${skipped.map((s) => `"${s.title}"`).join(', ')}. Compress ${skipped.length === 1 ? 'it' : 'them'} once ${skipped.length === 1 ? 'it finishes' : 'they finish'}.`
    : '';
  const items = list.filter((s) => !skipped.includes(s) && !(state.activeSessionId === s.sessionId && state.conversationId));
  if (!items.length) return showBanner('Nothing to compress.', skipNote || (list.length ? 'Close the open chat first.' : 'Archive some chats first.'));
  const size = items.reduce((n, s) => n + (s.fileSize || 0), 0);
  const ok = !confirm || await askConfirm(
    `Compress ${plural(items.length, 'chat')}?`,
    `Their transcripts${size ? ` (about ${bytes(size)})` : ''} are gzipped in place to roughly a third. They disappear from Claude Code and Claude Desktop until you restore them from Archived → Compressed. Each file is checked before its original is removed.`,
    'Compress',
  );
  if (!ok) return;
  // A kept idle chat's CLI would write on to the transcript being gzipped: close it first.
  const chosen = new Set(items.map((s) => sessionKey(s.profileId, s.sessionId)));
  for (const view of [...state.views.values()]) {
    if (view.status === 'idle' && chosen.has(sessionKey(currentProfileId(view.saved), view.saved.activeSessionId))) dropIdleView(view);
  }
  showBanner(`Compressing ${plural(items.length, 'chat')}…`, null, { info: true });
  const r = await bridge.compressChats({
    items: items.map((s) => ({ profileId: s.profileId, sessionId: s.sessionId, title: s.title, cwd: s.cwd, lastModified: s.lastModified })),
  });
  state.compressed = r.items || [];
  const done = r.results.filter((x) => x.ok);
  const failed = r.results.filter((x) => !x.ok);
  const saved = done.reduce((n, x) => n + (x.before - x.after), 0);
  const summary = `Compressed ${plural(done.length, 'chat')}, freeing ${bytes(saved)}.`;
  if (failed.length) showBanner(summary, [`${failed.length} not compressed: ${failed[0].error}`, skipNote].filter(Boolean).join(' '));
  else showResult(summary, [skipNote, 'Find them under Archived → Compressed.'].filter(Boolean).join(' '));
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
  const { sheet, sub, close } = openSheet({ title: 'Clean up worktrees', className: 'worktrees-sheet' });
  sub.textContent = 'Scanning the repos your chats used…';

  const data = await bridge.scanWorktrees();
  if (!data.ok) return (sub.textContent = data.error);
  const removable = data.items.filter((i) => i.action !== 'keep');
  sub.textContent = data.items.length
    ? `${plural(data.items.length, 'worktree')} in ${plural(data.repos, 'repo')}. ${removable.length} can go safely, freeing about ${bytes(data.removableBytes)}. Only clean worktrees whose commits are all on a remote are offered.`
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
      if (item.chats.length) bits.push(`${plural(item.chats.length, 'chat')}: ${item.chats[0].title}`);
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
      `Remove ${plural(items.length, 'worktree')}?`,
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
    const summary = `Removed ${plural(done, 'worktree')}.`;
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

function readDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveDraft(text, key = chatKey()) {
  const drafts = readDrafts();
  if (text && text.trim()) drafts[key] = text;
  else delete drafts[key];
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
}

function restoreDraft() {
  dom.input.value = readDrafts()[chatKey()] || '';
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
