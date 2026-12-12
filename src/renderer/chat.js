'use strict';
/* Conversation control: new/open chat, sending, background chats, archive, worktrees, drafts, attachments. */

/* ------------------------- conversation control ------------------------- */

function showBanner(text, remedy) {
  dom.banner.innerHTML = '';
  const line = node('div');
  line.textContent = text;
  dom.banner.appendChild(line);
  if (remedy) {
    const hint = node('div', 'remedy');
    hint.textContent = remedy;
    dom.banner.appendChild(hint);
  }
  dom.banner.hidden = false;
}

function clearBanner() {
  dom.banner.hidden = true;
  dom.banner.innerHTML = '';
}

function setBusy(busy) {
  state.busy = busy;
  dom.sendBtn.hidden = busy;
  dom.stopBtn.hidden = !busy;
  dom.statusHint.textContent = busy
    ? 'Working… Enter queues a message · ⌘. to stop'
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
  state.lastCost = 0;
  state.nudged = false;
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
  state.nudged = false;
  renderSpend();
  clearMessages();
  clearBanner();
  setBusy(false);
  state.outputs = [];
  renderOutputs();

  state.profileId = session.profileId;
  state.activeProfileId = session.profileId;
  state.activeSessionId = session.sessionId;
  state.pendingResume = session.sessionId;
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

async function ensureConversation() {
  if (state.conversationId) return true;
  const result = await bridge.startConversation({
    profileId: state.profileId,
    cwd: state.cwd,
    resume: state.pendingResume || undefined,
    permissionMode: state.permissionMode,
    model: state.chosenModel || undefined,
    effort: state.effort || undefined,
    // Switched off before the first turn, so it starts with the right tool list.
    mcpOff: [...offSet()],
  });
  if (!result.ok) {
    showBanner(result.error, result.remedy);
    return false;
  }
  state.conversationId = result.conversationId;
  state.activeProfileId = state.profileId;
  if (result.cwd && result.cwd !== state.cwd) await setCwd(result.cwd);
  state.pendingResume = null;
  clearBanner();
  return true;
}

async function send() {
  const text = dom.input.value.trim();
  if (!text && !state.attachments.length) return;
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
    if (bubble) {
      bubble.classList.add('queued');
      bubble.title = 'Queued: runs when the current reply ends';
    }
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
  'connectors', 'outputs', 'bgTasks', 'nudged', 'stopping', 'permissionMode', 'models', 'modelsFor',
  'chosenModel', 'effort',
];

const findView = (test) => [...state.views.values()].find(test) || null;

function currentTitle() {
  const s = state.sessionsByKey.get(`${state.activeProfileId || state.profileId}:${state.activeSessionId}`);
  return s?.title || dom.messages.querySelector('.bubble-user')?.textContent?.slice(0, 60) || 'New chat';
}

/** Move a running chat aside so the window can show another. Returns false when idle. */
function parkCurrentChat() {
  if (!state.conversationId || !state.busy) return false;
  const view = { saved: {}, buffered: [], status: 'working', title: currentTitle(), since: Date.now() };
  for (const field of VIEW_FIELDS) view.saved[field] = state[field];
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
  if (event.kind === 'init') s.activeSessionId = event.sessionId;
  if (event.kind === 'permission-request') {
    view.status = 'needs-you';
    notify('Claude needs your OK', `${view.title}: ${event.toolName}`, view);
  } else if (event.kind === 'turn-end') {
    if (typeof event.costUsd === 'number') {
      recordSpend(Math.max(0, event.costUsd - (s.lastCost || 0)), event.usage);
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
  showBanner(`Compressing ${items.length} chat${items.length === 1 ? '' : 's'}…`);
  const r = await bridge.compressChats({
    items: items.map((s) => ({ profileId: s.profileId, sessionId: s.sessionId, title: s.title, cwd: s.cwd, lastModified: s.lastModified })),
  });
  state.compressed = r.items || [];
  const done = r.results.filter((x) => x.ok);
  const failed = r.results.filter((x) => !x.ok);
  const saved = done.reduce((n, x) => n + (x.before - x.after), 0);
  showBanner(
    `Compressed ${done.length} chat${done.length === 1 ? '' : 's'}, freeing ${bytes(saved)}.`,
    failed.length ? `${failed.length} not compressed: ${failed[0].error}` : 'Find them under Archived → Compressed.',
  );
  state.sidebarSig = '';
  refreshSessions();
}

async function restoreCompressed(item) {
  showBanner(`Restoring "${item.title}"…`);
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
      name.textContent = item.path.includes('/.claude/worktrees/') ? item.path.split('/.claude/worktrees/')[1] : tilde(item.path);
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
    showBanner(
      `Removed ${done} worktree${done === 1 ? '' : 's'}.`,
      failed.length ? `${failed.length} kept: ${failed[0].error}` : 'Their chats keep their history; opening one runs from the nearest folder that still exists.',
    );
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
    label.textContent = file.split('/').pop();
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
