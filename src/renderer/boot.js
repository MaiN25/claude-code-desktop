'use strict';
/* Event wiring and start-up. Loaded last: it runs code, the others only define it. */

/* ------------------------------- events ------------------------------- */

/**
 * One handler per event kind from runner.js and messages.js, called with (event, lane).
 * test/event-kinds.test.js checks that every kind the main process emits has one.
 */
const CONVERSATION_EVENTS = {
  // Nothing on screen: send() and peer-message open turns themselves. A parked chat uses turn-start in bufferEvent.
  started: () => {},
  'turn-start': () => {},
  init: (event) => {
    // Choices made before a chat had an id belong to that chat only: a
    // reopened chat already has its own, and must not take a leftover.
    const wasNew = !state.activeSessionId;
    state.activeSessionId = event.sessionId;
    // A fresh start after a failure: the old run's output is already shown.
    if (cliOutput.failed) resetCliOutput();
    if (wasNew && state.mcpOff.pending) {
      state.mcpOff[chatKey()] = state.mcpOff.pending;
      bridge.setPrefs({ mcpOff: state.mcpOff });
    }
    if (wasNew && state.chatModels.pending) state.chatModels[chatKey()] = state.chatModels.pending;
    if (wasNew && state.subChatParent) linkSubChat(chatKey(), state.subChatParent);
    state.subChatParent = null;
    dropPendingChoices();
    // A chat started on the defaults records them too, so a later change
    // of default for another chat does not move this one to a new model.
    if (!state.chatModels[chatKey()]) state.chatModels[chatKey()] = { model: state.chosenModel, effort: state.effort };
    bridge.setPrefs({ chatModels: state.chatModels });
    state.model = event.model;
    state.toolCount = event.toolCount;
    state.connectors = event.mcpServers || [];
    rememberSlashNames(currentProfileId(), event.slashCommands);
    renderConnectors();
    renderStatusLine();
    renderModelPicker();
    loadModels();
    refreshSessions();
    refreshContextUsage();
  },
  'task-started': (event) => {
    // The card may not exist yet; remember it until the tool_use arrives.
    if (!event.toolId) return;
    if (state.toolIndex.has(event.toolId)) markAsSubsession(event.toolId, event);
    else state.pendingTasks.set(event.toolId, event);
  },
  'background-tasks': (event) => {
    state.bgTasks = event.tasks || [];
    renderBackgroundTasks();
    updateNotFinalMarker();
    // A chat on screen listed only for its background tasks leaves the list once they end.
    if (state.onScreenBg && !onScreenBgRunning()) {
      state.onScreenBg = null;
      renderSessions();
    }
  },
  commands: (event) => rememberCommands(currentProfileId(), event.commands),
  'command-output': (event, lane) => addCommandOutput(event.text, lane),
  delta: (event, lane) => addDelta(lane, event.channel, event.text),
  'assistant-text': (event, lane) => addAssistantText(event.text, lane, 'text', { uuid: event.uuid || null, leg: state.activeSessionId }),
  'assistant-thinking': (event, lane) => addAssistantText(event.text, lane, 'thinking'),
  'tool-use': (event, lane) => addToolUse(event.toolId, event.name, event.input, lane),
  'tool-result': (event, lane) => addToolResult(event.toolId, event.text, event.isError, lane),
  'command-state': (event) => {
    state.sawCommandStates = true;
    updateQueuedMessage(event.uuid, event.state);
  },
  'task-result': (event) => addTaskResult(event),
  'peer-message': (event, lane) => {
    // Another session wrote to this chat; the CLI answers it as a turn of its own.
    sealStream(lane);
    appendTurn(lane, quotedCard(event.name ? `From ${event.name}` : 'From another session', event.text || ''));
    if (lane === MAIN_LANE && !state.busy) {
      startTurnGroup(MAIN_LANE);
      setBusy(true);
    }
    autoScroll();
  },
  'rate-limit': (event) => {
    if (typeof handleRateLimit === 'function') handleRateLimit(event);
  },
  compact: (event) => {
    if (typeof handleCompactEvent === 'function') handleCompactEvent(event);
  },
  'peer-hold': (event) => {
    if (typeof handleHeldPeerMessage === 'function') handleHeldPeerMessage(event);
  },
  'peer-hold-settled': (event) => {
    if (typeof handleHeldPeerSettled === 'function') handleHeldPeerSettled(event);
  },
  'sub-chat-proposal': (event) => {
    addSubChatProposal(event);
    if (!document.hasFocus() && !state.replayingBuffer) notify('Claude needs your OK', `${currentTitle()}: start a sub-chat?`);
  },
  'sub-chat-settled': (event) => dismissSubChatCard(event.requestId),
  'permission-settled': (event) => settlePermissionCard(event.requestId, event.text),
  'mcp-elicitation': (event) => {
    addElicitationCard(event);
    if (typeof noteConnectorElicitation === 'function') noteConnectorElicitation(event.server);
    if (!document.hasFocus() && !state.replayingBuffer) {
      notify('A connector needs you', `${currentTitle()}: ${event.server || 'connector'} ${event.mode === 'url' ? 'asks you to sign in' : 'asks for details'}`);
    }
  },
  'mcp-elicitation-settled': (event) => settleElicitationCard(event.requestId, event.text),
  'permission-request': (event) => {
    addPermissionRequest(event);
    if (!document.hasFocus() && !state.replayingBuffer) notify('Claude needs your OK', `${currentTitle()}: ${event.toolName}`);
  },
  'turn-end': (event) => {
    state.lastActivity = Date.now();
    for (const key of state.lanes.keys()) sealStream(key);
    // A stop already said "Stopped."; the SDK's matching error result adds nothing.
    if (event.text && !state.stopping) addNotice(event.text, event.isError ? 'error' : 'info');
    // A failed turn shows what Claude Code printed; a good one forgets it.
    if (event.isError && !state.stopping) showCliOutput({ failed: true });
    else resetCliOutput();
    keyedNotices.clear();
    state.stopping = false;
    // The footer shows this turn's share of the chat's running total.
    const turnCost = applyTurnCost(state, event, currentTitle());
    addTurnFooter(turnCost === null ? event : { ...event, costUsd: turnCost });
    finishTurnGroup(MAIN_LANE, event.durationMs);
    markIfNotFinal();
    if (!state.replayingBuffer) autoReviewTurn();
    if (!document.hasFocus() && !state.replayingBuffer && !state.queuedCount) notify('Reply finished', currentTitle());
    if (state.queuedCount > 0) {
      // A message still waiting becomes the next turn; stay busy for it.
      // With state reports, its "started" opens that turn; without, do it here.
      if (!state.sawCommandStates) {
        state.queuedCount -= 1;
        unmarkQueued();
        startTurnGroup(MAIN_LANE);
      }
      return;
    }
    setBusy(false);
    refreshSessions();
    refreshContextUsage();
  },
  notice: (event) => {
    if (event.key) upsertNotice(event.key, event.text, event.level || 'info');
    else addNotice(event.text, event.level || 'info');
  },
  error: (event) => {
    addNotice(event.text, 'error');
    showCliOutput({ failed: true });
    setBusy(false);
  },
  closed: () => {
    setBusy(false);
    state.conversationId = null;
    // The CLI process ended (an error, a crash, a sleep). The next message
    // must resume this chat, not start a blank one that has lost the thread.
    if (state.activeSessionId) state.pendingResume = state.activeSessionId;
    renderStatusLine();
  },
  stderr: (event) => {
    console.warn('[cli]', event.text);
    noteCliOutput(event.text);
  },
};

function handleConversationEvent(event) {
  // Own keys only, so a kind such as "constructor" never reaches Object.prototype.
  if (Object.hasOwn(CONVERSATION_EVENTS, event.kind)) CONVERSATION_EVENTS[event.kind](event, event.lane || MAIN_LANE);
}

/* --------------------------- updatable notices --------------------------- */

/**
 * Notices sent with a `key` (an API retry, attempt by attempt) replace their
 * own text instead of stacking. Forgotten at the end of each turn.
 */
const keyedNotices = new Map();

function upsertNotice(key, text, level = 'info') {
  const held = keyedNotices.get(key);
  if (held && held.isConnected) {
    held.className = `notice ${level}`;
    held.textContent = text;
    return;
  }
  sealStream(MAIN_LANE);
  const notice = node('div', `notice ${level}`);
  notice.textContent = text;
  appendTurn(MAIN_LANE, notice);
  keyedNotices.set(key, notice);
  autoScroll();
}

/* --------------------------- Claude Code output --------------------------- */

/**
 * What the CLI printed to stderr. Most of it is noise, so it stays in the
 * console unless a line looks like a real error or the chat fails; then it
 * shows as one collapsed "Claude Code output" card, which later lines extend.
 */
const CLI_ERROR_LINE = /error|fatal|failed/i;
const CLI_OUTPUT_MAX_LINES = 200;
const cliOutput = { conversationId: null, lines: [], card: null, pre: null, failed: false };

function resetCliOutput() {
  Object.assign(cliOutput, { conversationId: state.conversationId, lines: [], card: null, pre: null, failed: false });
}

function noteCliOutput(text) {
  if (cliOutput.conversationId !== state.conversationId) resetCliOutput();
  const lines = String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean);
  if (!lines.length) return;
  cliOutput.lines.push(...lines);
  if (cliOutput.lines.length > CLI_OUTPUT_MAX_LINES) cliOutput.lines.splice(0, cliOutput.lines.length - CLI_OUTPUT_MAX_LINES);
  if (cliOutput.failed || cliOutput.card?.root.isConnected || lines.some((line) => CLI_ERROR_LINE.test(line))) showCliOutput();
}

function showCliOutput({ failed = false } = {}) {
  if (cliOutput.conversationId !== state.conversationId) resetCliOutput();
  // Lines that arrive after a failure (the process flushing as it exits) show too.
  if (failed) cliOutput.failed = true;
  if (!cliOutput.lines.length) return;
  const text = cliOutput.lines.join('\n');
  if (cliOutput.card?.root.isConnected) {
    cliOutput.pre.textContent = text;
    cliOutput.card.sub.textContent = lineCount(text);
    return;
  }
  sealStream(MAIN_LANE);
  cliOutput.card = makeCard('Claude Code output', lineCount(text), { collapsed: true });
  cliOutput.pre = node('pre', 'quoted');
  cliOutput.pre.textContent = text;
  cliOutput.card.body.appendChild(cliOutput.pre);
  appendTurn(MAIN_LANE, cliOutput.card.root);
  autoScroll();
}

bridge.onConversationEvent(routeConversationEvent);

/** What each menu command does: one entry per command in `Shortcuts.COMMANDS`. */
const MENU_COMMANDS = {
  'new-chat': () => newChat({ keepFolder: true }),
  'pick-folder': () => pickFolder(),
  interrupt: () => stop(),
  compact: () => compactChat(),
  'focus-input': () => dom.input.focus(),
  'search-chats': () => {
    dom.sessionSearch.focus();
    dom.sessionSearch.select();
  },
  'toggle-sidebar': () => toggleSidebar(),
  'toggle-panel': () => togglePanel(),
  'toggle-theme': () => toggleTheme(),
  'follow-system-theme': () => followSystemTheme(),
  'mode-recent': () => setSidebarMode('recent'),
  'mode-project': () => setSidebarMode('project'),
  'mode-group': () => setSidebarMode('group'),
  'collapse-sidebar': () => collapseSidebar(),
  'expand-groups': () => expandGroups(),
  'show-archived': () => toggleArchived(),
  'collapse-steps': () => setTranscriptOpen(false),
  'expand-steps': () => setTranscriptOpen(true),
  'review-stale': () => openTidyUp(),
  'compress-archived': () => compressSessions(state.sessions.filter(isArchived)),
  worktrees: () => openWorktrees(),
  providers: () => openProviders(state.profileId),
  'sync-setup': () => syncSetupToAll(),
  'manage-config': () => openManageConfig(),
  permissions: () => openPermissions(),
  shortcuts: () => openShortcuts(),
};
// A command added to the registry without a handler here would do nothing from the menu.
for (const { id } of Shortcuts.COMMANDS) if (!MENU_COMMANDS[id]) console.warn(`No handler for the menu command "${id}".`);

bridge.onMenuCommand((command) => MENU_COMMANDS[command]?.());

async function pickFolder() {
  const result = await bridge.pickFolder({ defaultPath: state.cwd });
  if (!result.ok) return;
  await setCwd(result.path);
  await bridge.setPrefs({ lastCwd: result.path });
  if (state.conversationId) {
    await newChat({ keepFolder: true, notice: `Folder changed to ${tilde(result.path)}. New chat started.` });
  }
}

async function stop() {
  if (!state.conversationId) return;
  state.stopping = true;
  await bridge.interrupt({ conversationId: state.conversationId });
  setBusy(false);
  addNotice('Stopped.');
}

function toggleSidebar() {
  const hidden = dom.app.classList.toggle('sidebar-hidden');
  layoutPanes();
  bridge.setPrefs({ sidebarHidden: hidden });
}

/** The panel button names what a click does; its tooltip adds the shortcut. */
function renderPanelBtn() {
  const hidden = dom.app.classList.contains('panel-hidden');
  const label = hidden ? 'Show info panel' : 'Hide info panel';
  dom.panelBtn.replaceChildren(icon('panel-right'));
  dom.panelBtn.setAttribute('aria-label', label);
  dom.panelBtn.dataset.baseTitle = label;
  const keys = shortcutLabel('toggle-panel');
  dom.panelBtn.title = `${label}${keys ? ` (${keys})` : ''}`;
}

/** The fold button shows the action it will take: collapse while steps are open, else expand. */
function renderFoldBtn() {
  const btn = el('fold-btn');
  btn.replaceChildren(icon(transcriptHasOpenSteps() ? 'collapse-all' : 'expand-all'));
}

function togglePanel() {
  const hidden = dom.app.classList.toggle('panel-hidden');
  renderPanelBtn();
  layoutPanes();
  bridge.setPrefs({ panelHidden: hidden });
}

function resizeInput() {
  dom.input.style.height = 'auto';
  dom.input.style.height = Math.min(dom.input.scrollHeight, 220) + 'px';
}

dom.input.addEventListener('input', () => {
  resizeInput();
  saveDraft(dom.input.value);
});
wireSlashPopup();
dom.input.addEventListener('keydown', (e) => {
  // While the / popup is open, its keys complete a command instead of sending.
  if (slashKeydown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    send();
  }
});
dom.sendBtn.addEventListener('click', send);
dom.stopBtn.addEventListener('click', stop);
dom.newChat.addEventListener('click', () => newChat({ keepFolder: true }));
dom.refresh.addEventListener('click', refreshSessions);

// History changes outside this window: a terminal session, Claude Desktop, or a
// second window of this app. The main process watches the files; focus is the
// belt-and-braces catch in case an event was missed while the app was away.
bridge.onSessionsChanged(() => {
  refreshSessions();
  // A chat's process wrote its cost record, or another app used Claude Code.
  loadSpendHistory({ soon: true });
});
bridge.onSpend(({ usd }) => {
  recordSpend(usd, null, { kind: 'title' });
  renderSpend();
});
window.addEventListener('focus', () => refreshSessions());
dom.cwdBtn.addEventListener('click', pickFolder);
dom.themeBtn.addEventListener('click', toggleTheme);
dom.panelBtn.addEventListener('click', togglePanel);
dom.ctxRefresh.addEventListener('click', () => refreshContextUsage('full'));
dom.mcpRefresh.addEventListener('click', refreshConnectors);
dom.compactBtn.addEventListener('click', compactChat);
dom.modelSelect.addEventListener('change', (e) => chooseModel({ model: e.target.value }));
dom.effortSelect.addEventListener('change', (e) => chooseModel({ effort: e.target.value }));
dom.modelSelect.addEventListener('focus', loadModels);

/**
 * The settings picked from a select in the panel. `key` names the pref, and
 * the state field too when `inState`; `load` reads the pref with its default,
 * `write` turns the value into the option to show, `read` turns it back.
 * `custom` labels an option for a value set by hand in prefs.json.
 */
const SELECT_SETTINGS = [
  {
    el: dom.compactAtSelect,
    key: 'compactAt',
    inState: true,
    load: (v) => (v === undefined ? 200000 : v),
    write: (v) => (v ? String(v) : ''),
    read: (s) => (s ? Number(s) : null),
    custom: (v) => `${formatTokens(v)} tokens`,
    then: () => maybeNudgeCompact(),
  },
  { el: dom.subagentSelect, key: 'subagentModel', inState: true, load: (v) => v || 'auto' },
  { el: dom.autoReviewSelect, key: 'autoReview', inState: true, load: (v) => v || 'turn' },
  { el: dom.topicCheckSelect, key: 'topicCheck', inState: true, load: (v) => v || 'on' },
  {
    el: dom.coldCompactSelect,
    key: 'coldCompact',
    inState: true,
    load: (v) => v !== false,
    write: (v) => (v ? 'on' : 'off'),
    read: (s) => s === 'on',
  },
  {
    el: dom.subagentsWaitSelect,
    key: 'subagentsWait',
    load: (v) => v !== false,
    write: (v) => (v ? 'wait' : 'background'),
    read: (s) => s === 'wait',
  },
  { el: dom.subagentUseSelect, key: 'subagentUse', load: (v) => v || 'needed' },
  {
    el: document.getElementById('keep-idle-select'),
    key: 'keepIdle',
    inState: true,
    load: (v) => v || '15',
    then: () => applyKeepIdle(),
  },
];

for (const setting of SELECT_SETTINGS) {
  setting.el.addEventListener('change', (e) => {
    const value = setting.read ? setting.read(e.target.value) : e.target.value;
    if (setting.inState) state[setting.key] = value;
    bridge.setPrefs({ [setting.key]: value });
    setting.then?.();
  });
}

/** Start-up: each setting from prefs into state and onto its select. */
function loadSelectSettings(prefs) {
  for (const setting of SELECT_SETTINGS) {
    const value = setting.load(prefs[setting.key]);
    if (setting.inState) state[setting.key] = value;
    const shown = setting.write ? setting.write(value) : value;
    if (setting.custom && ![...setting.el.options].some((o) => o.value === shown)) {
      setting.el.add(new Option(setting.custom(value), shown), 0);
    }
    setting.el.value = shown;
  }
}

function renderKeepAwake(on) {
  state.keepAwake = Boolean(on);
  dom.keepAwake.classList.toggle('on', state.keepAwake);
  dom.keepAwake.setAttribute('aria-checked', String(state.keepAwake));
}

dom.keepAwake.addEventListener('click', async () => {
  const result = await bridge.keepAwake({ on: !state.keepAwake });
  renderKeepAwake(result.on);
  bridge.setPrefs({ keepAwake: state.keepAwake });
});
dom.attachBtn.addEventListener('click', async () => {
  const result = await bridge.pickFiles();
  if (result.ok) addAttachments(result.paths);
});
dom.sessionSearch.addEventListener('input', (e) => {
  state.filter = e.target.value;
  if (state.textSearch && state.textSearch.term !== state.filter.trim()) state.textSearch = null;
  renderSessions();
});
// Enter searches inside the chats themselves, not just their titles.
dom.sessionSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && state.filter.trim().length >= 2) {
    e.preventDefault();
    searchInsideChats(state.filter.trim());
  }
  if (e.key === 'Escape') {
    dom.sessionSearch.value = '';
    state.filter = '';
    state.textSearch = null;
    renderSessions();
  }
});
/** The one path that changes sidebar grouping, from the control or the menu. */
function setSidebarMode(mode) {
  if (!mode || mode === state.sidebarMode) return;
  state.sidebarMode = mode;
  bridge.setPrefs({ sidebarMode: mode });
  renderSessions();
}

dom.sidebarModes.addEventListener('click', (e) => {
  setSidebarMode(e.target.closest('button')?.dataset.mode);
});

dom.newGroup.addEventListener('click', () => createGroup());
dom.collapseAll.addEventListener('click', collapseSidebar);
el('tidy-link').addEventListener('click', openTidyUp);
// ⊟ folds whatever is open; with nothing open it unfolds all. ⌥-click always unfolds.
el('fold-btn').addEventListener('click', (e) => {
  setTranscriptOpen(e.altKey || !transcriptHasOpenSteps());
  renderFoldBtn();
});
el('fold-btn').addEventListener('mouseenter', renderFoldBtn);
el('fold-btn').addEventListener('focus', renderFoldBtn);
dom.attachBtn.replaceChildren(icon('paperclip'));
renderFoldBtn();

// The menu is a floating element, so anything that moves or defocuses it closes it.
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
window.addEventListener('resize', layoutPanes);
dom.sessionList.addEventListener('scroll', closeMenu);
document.addEventListener('mousedown', (e) => {
  if (!dom.menu.hidden && !dom.menu.contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !dom.menu.hidden) closeMenu();
});
document.getElementById('permission-rules').addEventListener('click', () => openPermissions());
dom.permissionMode.addEventListener('change', async (e) => {
  const before = state.permissionMode;
  const mode = e.target.value;
  if (state.conversationId) {
    const r = await bridge.setPermissionMode({ conversationId: state.conversationId, mode });
    if (!r.ok) {
      // Put the picker back: it must show the mode the chat really runs in.
      dom.permissionMode.value = before;
      addNotice(`Could not switch to "${e.target.selectedOptions[0]?.textContent || mode}": ${r.error || 'Claude Code refused the change.'}`);
      return;
    }
  }
  state.permissionMode = mode;
  // Remembered for the next launch, except Bypass: the app never starts in a
  // mode where nothing asks.
  bridge.setPrefs({ permissionMode: mode === 'bypassPermissions' ? 'default' : mode });
});

// Drag and drop onto the window attaches files.
let dragDepth = 0;
/** Only an OS file drag opens the attach overlay; dragging a chat must not. */
const draggingFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  if (++dragDepth === 1) dom.dropOverlay.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (draggingFiles(e)) e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  if (--dragDepth <= 0) {
    dragDepth = 0;
    dom.dropOverlay.hidden = true;
  }
});
window.addEventListener('drop', (e) => {
  dragDepth = 0;
  dom.dropOverlay.hidden = true;
  if (!draggingFiles(e)) return;
  e.preventDefault();
  const paths = [...(e.dataTransfer?.files || [])].map((f) => f.path).filter(Boolean);
  if (paths.length) addAttachments(paths);
});

document.addEventListener('click', (e) => {
  const anchor = e.target.closest?.('a[href^="http"]');
  if (!anchor) return;
  e.preventDefault();
  window.open(anchor.href, '_blank');
});

/* ------------------------------ bootstrap ------------------------------ */

/** Platform touches: frame padding for macOS, shortcut labels in the page for the rest. */
function applyPlatform() {
  document.body.classList.add(IS_MAC ? 'platform-mac' : 'platform-other');
  if (IS_MAC) return;
  for (const el of document.querySelectorAll('[title]')) el.title = keyLabel(el.title);
  for (const el of document.querySelectorAll('.kbd')) el.textContent = keyLabel(el.textContent);
}

(async function init() {
  applyPlatform();
  const boot = await bridge.bootstrap();
  state.profiles = boot.profiles;
  state.home = boot.home;
  state.sidebarMode = SIDEBAR_MODES.has(boot.sidebarMode) ? boot.sidebarMode : 'recent';
  state.collapsedProjects = new Set(boot.collapsedProjects || []);
  state.collapsedParents = new Set(boot.collapsedParents || []);
  state.groups = Groups.normalizeGroups(boot.groups || []);
  state.openRows = new Set(boot.openRows || []);
  state.showArchived = Boolean(boot.showArchived);
  state.archived = new Set(boot.archived || []);
  state.pinned = new Set(boot.pinned || []);
  state.forks = boot.forks || {};
  state.shortcuts = boot.shortcuts || {};
  renderShortcutHints();
  state.mcpOff = boot.mcpOff || {};
  state.spend = boot.spend || {};
  loadSpendHistory();
  state.chosenModel = state.defaultModel = boot.model || null;
  state.effort = state.defaultEffort = boot.effort || null;
  state.chatModels = boot.chatModels || {};
  state.chatTools = boot.chatTools || {};
  loadSelectSettings(boot);
  state.permissionMode = boot.permissionMode || 'default';
  dom.permissionMode.value = state.permissionMode;
  renderStatusLine();
  state.desktopArchiveSeen = new Set(boot.desktopArchiveSeen || []);
  state.desktopGroupsSeen = new Set(boot.desktopGroupsSeen || []);
  state.archiveDecisions = boot.archiveDecisions || {};
  setPaneWidth('sidebar', boot.sidebarWidth || PANE_LIMITS.sidebar.base, { save: false });
  setPaneWidth('panel', boot.panelWidth || PANE_LIMITS.panel.base, { save: false });
  wireResizer(dom.sidebarResizer, 'sidebar');
  wireResizer(dom.panelResizer, 'panel');
  applyTheme(boot.theme || 'system');
  if (boot.sidebarHidden) dom.app.classList.add('sidebar-hidden');
  if (boot.panelHidden) dom.app.classList.add('panel-hidden');
  renderPanelBtn();
  layoutPanes();
  if (boot.keepAwake) renderKeepAwake((await bridge.keepAwake({ on: true })).on);

  const preferred =
    state.profiles.find((p) => p.id === boot.lastProfile && p.ok) ||
    state.profiles.find((p) => p.ok) ||
    state.profiles[0];
  state.profileId = preferred?.id || null;
  renderProfileSwitch();
  renderModelPicker();

  await setCwd(boot.lastCwd || boot.home);

  const blocked = state.profiles.filter((p) => !p.ok);
  if (boot.setupProblem) showBanner(boot.setupProblem.reason, boot.setupProblem.remedy);
  else if (blocked.length && blocked.some((p) => p.id === state.profileId)) {
    showBanner(blocked[0].reason, blocked[0].remedy);
  }

  renderChatPanels();
  refreshCompressed();
  await refreshSessions();
  dom.input.focus();
  // Offer to tidy idle chats once the list is on screen, never before. What
  // Claude Desktop already archived is offered first, so the two prompts do
  // not arrive together and the idle list does not re-offer the same chats.
  setTimeout(async () => {
    // No pop-ups at launch: idle chats and Desktop archives wait behind the
    // sidebar's Tidy up link until you choose to look.
    await importDesktopGroups();
    renderTidyLink();
  }, 900);
})();
