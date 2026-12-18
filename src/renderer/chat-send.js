'use strict';
/* Sending from the message box: send(), the slash commands the app answers itself, the cold-cache and new-topic
 * checks that may stop a message to offer something cheaper, drafts and attachments. Split from chat.js, which
 * owns the chat switch (chatEpoch) every send checks so a message never lands in the chat that replaced its own. */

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
      return openConnectorsSheet();
    case 'model':
      return openModelPicker(args);
    case 'context':
      revealPanelSection(dom.ctxList);
      return refreshContextUsage('detail');
    case 'spend':
      revealPanelSection(dom.spend);
      return renderSpend();
    case 'usage':
      // Plan usage first; spend sits just below it in the panel.
      revealPanelSection(document.getElementById('plan-usage'));
      renderSpend();
      if (!state.conversationId && !(await ensureConversation())) return renderPlanPanel();
      return refreshPlan({ force: true });
    case 'providers':
      return openProviders(state.profileId);
    case 'permissions':
      return openPermissions();
    case 'claude-settings':
      return openClaudeSettings();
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
  if (state.archived.has(chatKey())) unarchiveLocally(chatKey());
  showPendingChat(text);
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
      label: 'Compact chat, then send',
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
      label: 'Keep here',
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

function saveDraft(text) {
  const drafts = readDrafts();
  const key = chatKey();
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
    if (/\.(png|jpe?g|gif|webp)$/i.test(file)) {
      bridge.imageInfo({ path: file }).then((r) => {
        if (r.ok) label.title = `${file}\n${r.text}`;
      });
    }
    const remove = node('button');
    remove.append(icon('close', { size: 12 }));
    remove.title = 'Remove';
    remove.setAttribute('aria-label', `Remove ${baseName(file)}`);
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

/**
 * A new chat's row at send time. The listing reads session files, which the SDK
 * writes only after its first entry, so without this the row waits for the file.
 */
function showPendingChat(text) {
  const profileId = currentProfileId();
  if (state.sessionsByKey.has(sessionKey(profileId, state.activeSessionId))) return;
  if (state.pendingChats.some((r) => r.conversationId === state.conversationId)) return;
  state.pendingChats.push(
    PendingChats.makeRow({
      profileId,
      conversationId: state.conversationId,
      sessionId: state.activeSessionId,
      text,
      cwd: state.cwd,
      now: Date.now(),
    }),
  );
  const merged = PendingChats.merge(state.sessions.filter((s) => !s.pending), state.pendingChats, Date.now());
  state.sessions = merged.sessions;
  state.sessionsByKey = new Map(state.sessions.map((s) => [sessionKey(s), s]));
  renderSessions();
}
