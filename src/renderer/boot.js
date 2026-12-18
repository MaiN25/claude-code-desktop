'use strict';
/*
 * Event routing and start-up. Loaded last: it is the only file that runs code at load.
 * The conversation-event table lives here (test/event-kinds.test.js reads it); the
 * definitions it and the wiring use are in boot-cli-output.js, boot-commands.js and
 * boot-wiring.js, which load before this file.
 */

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
    // The row added at send time now has its real id; the file's listing replaces it.
    PendingChats.adoptSessionId(state.pendingChats, event.conversationId, event.sessionId);
    const group = wasNew && state.newChatGroupId ? groupById(state.newChatGroupId) : null;
    state.newChatGroupId = null;
    if (group) addToGroup(group, sessionKey(currentProfileId(), event.sessionId));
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
  'rate-limit': (event) => handleRateLimit(event),
  compact: (event) => handleCompactEvent(event),
  'peer-hold': (event) => handleHeldPeerMessage(event),
  'peer-hold-settled': (event) => handleHeldPeerSettled(event),
  'sub-chat-proposal': (event) => {
    addSubChatProposal(event);
    if (!document.hasFocus() && !state.replayingBuffer) notify('Claude needs your OK', `${currentTitle()}: start a sub-chat?`);
  },
  'sub-chat-settled': (event) => dismissSubChatCard(event.requestId),
  'permission-settled': (event) => settlePermissionCard(event.requestId, event.text),
  'mcp-elicitation': (event) => {
    addElicitationCard(event);
    noteConnectorElicitation(event.server);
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

bridge.onConversationEvent(routeConversationEvent);

// A command added to the registry without a handler here would do nothing from the menu.
for (const { id } of Shortcuts.COMMANDS) if (!MENU_COMMANDS[id]) console.warn(`No handler for the menu command "${id}".`);
bridge.onMenuCommand((command) => MENU_COMMANDS[command]?.());

wireComposer();
wirePanel();
wireSidebar();
wireWindow();

/* ------------------------------ bootstrap ------------------------------ */

/** Platform touches: frame padding for macOS, shortcut labels in the page for the rest. */
function applyPlatform() {
  document.body.classList.add(IS_MAC ? 'platform-mac' : 'platform-other');
  if (IS_MAC) return;
  for (const el of document.querySelectorAll('[title]')) el.title = keyLabel(el.title);
  for (const el of document.querySelectorAll('.kbd')) el.textContent = keyLabel(el.textContent);
}

/** The sidebar's lists and the per-chat records, from the saved state. */
function loadSidebarState(boot) {
  state.sidebarMode = SIDEBAR_MODES.has(boot.sidebarMode) ? boot.sidebarMode : 'recent';
  state.collapsedProjects = new Set(boot.collapsedProjects || []);
  state.collapsedParents = new Set(boot.collapsedParents || []);
  state.groups = Groups.normalizeGroups(boot.groups || []);
  state.openRows = new Set(boot.openRows || []);
  state.showArchived = Boolean(boot.showArchived);
  state.archived = new Set(boot.archived || []);
  state.pinned = new Set(boot.pinned || []);
  state.forks = boot.forks || {};
}

/** Models, spend, permission mode and the archive memory, from the saved state. */
function loadChatState(boot) {
  state.mcpOff = boot.mcpOff || {};
  state.spend = boot.spend || {};
  loadSpendHistory();
  state.chosenModel = state.defaultModel = boot.model || null;
  state.effort = state.defaultEffort = boot.effort || null;
  state.chatModels = boot.chatModels || {};
  state.chatTools = boot.chatTools || {};
  loadSelectSettings(boot);
  state.permissionMode = boot.permissionMode;
  dom.permissionMode.value = state.permissionMode;
  renderStatusLine();
  state.desktopArchiveSeen = new Set(boot.desktopArchiveSeen || []);
  state.desktopGroupsSeen = new Set(boot.desktopGroupsSeen || []);
  state.archiveDecisions = boot.archiveDecisions || {};
}

/** Pane widths, theme and which panes start hidden. */
async function applyLayoutPrefs(boot) {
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
}

/** Pick the last used profile if it works, else the first that does, and show it. */
function chooseProfile(boot) {
  const preferred =
    state.profiles.find((p) => p.id === boot.lastProfile && p.ok) ||
    state.profiles.find((p) => p.ok) ||
    state.profiles[0];
  state.profileId = preferred?.id || null;
  renderProfileSwitch();
  renderModelPicker();
}

/** A banner when the setup is blocked, or the chosen profile cannot run. */
function showSetupBanner(boot) {
  const blocked = state.profiles.filter((p) => !p.ok);
  if (boot.setupProblem) showBanner(boot.setupProblem.reason, boot.setupProblem.remedy);
  else if (blocked.length && blocked.some((p) => p.id === state.profileId)) {
    showBanner(blocked[0].reason, blocked[0].remedy);
  }
}

(async function init() {
  applyPlatform();
  const boot = await bridge.bootstrap();
  state.profiles = boot.profiles;
  state.home = boot.home;
  loadSidebarState(boot);
  state.shortcuts = boot.shortcuts || {};
  renderShortcutHints();
  loadChatState(boot);
  await applyLayoutPrefs(boot);
  chooseProfile(boot);

  await setCwd(boot.lastCwd || boot.home);
  showSetupBanner(boot);

  renderChatPanels();
  refreshCompressed();
  await refreshSessions();
  // Only when nothing else has focus: the awaits above can outlast a click or a
  // sheet the person already opened, and this must not pull focus from them.
  if (!document.activeElement || document.activeElement === document.body) dom.input.focus();
  // No pop-ups at launch: idle chats and Desktop archives wait behind the
  // sidebar's Tidy up link until you choose to look. Desktop's groups are
  // imported once the list is on screen, never before.
  setTimeout(async () => {
    await importDesktopGroups();
    renderTidyLink();
  }, 900);
})();
