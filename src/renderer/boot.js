'use strict';
/* Event wiring and start-up. Loaded last: it runs code, the others only define it. */

/* ------------------------------- events ------------------------------- */

function handleConversationEvent(event) {
  const lane = event.lane || MAIN_LANE;

  switch (event.kind) {
    case 'init': {
      // Choices made before a chat had an id belong to that chat only: a
      // reopened chat already has its own, and must not take a leftover.
      const wasNew = !state.activeSessionId;
      state.activeSessionId = event.sessionId;
      if (wasNew && state.mcpOff.pending) {
        state.mcpOff[offKey()] = state.mcpOff.pending;
        bridge.setPrefs({ mcpOff: state.mcpOff });
      }
      if (wasNew && state.chatModels.pending) state.chatModels[offKey()] = state.chatModels.pending;
      if (wasNew && state.subChatParent) linkSubChat(offKey(), state.subChatParent);
      state.subChatParent = null;
      delete state.mcpOff.pending;
      delete state.chatModels.pending;
      // A chat started on the defaults records them too, so a later change
      // of default for another chat does not move this one to a new model.
      if (!state.chatModels[offKey()]) state.chatModels[offKey()] = { model: state.chosenModel, effort: state.effort };
      bridge.setPrefs({ chatModels: state.chatModels });
      state.model = event.model;
      state.toolCount = event.toolCount;
      state.connectors = event.mcpServers || [];
      renderConnectors();
      renderStatusLine();
      renderModelPicker();
      loadModels();
      refreshSessions();
      refreshContextUsage();
      break;
    }
    case 'task-started':
      // The card may not exist yet; remember it until the tool_use arrives.
      if (event.toolId) {
        if (state.toolIndex.has(event.toolId)) markAsSubsession(event.toolId, event);
        else state.pendingTasks.set(event.toolId, event);
      }
      break;
    case 'background-tasks':
      state.bgTasks = event.tasks || [];
      renderBackgroundTasks();
      updateNotFinalMarker();
      break;
    case 'delta':
      addDelta(lane, event.channel, event.text);
      break;
    case 'assistant-text':
      addAssistantText(event.text, lane, 'text', { uuid: event.uuid || null, leg: state.activeSessionId });
      break;
    case 'assistant-thinking':
      addAssistantText(event.text, lane, 'thinking');
      break;
    case 'tool-use':
      addToolUse(event.toolId, event.name, event.input, lane);
      break;
    case 'tool-result':
      addToolResult(event.toolId, event.text, event.isError, lane);
      break;
    case 'command-state':
      state.sawCommandStates = true;
      updateQueuedMessage(event.uuid, event.state);
      break;
    case 'task-result':
      addTaskResult(event);
      break;
    case 'sub-chat-proposal':
      addSubChatProposal(event);
      if (!document.hasFocus() && !state.replayingBuffer) notify('Claude needs your OK', `${currentTitle()}: start a sub-chat?`);
      break;
    case 'sub-chat-settled':
      dismissSubChatCard(event.requestId);
      break;
    case 'permission-settled':
      settlePermissionCard(event.requestId, event.text);
      break;
    case 'permission-request':
      addPermissionRequest(event);
      if (!document.hasFocus() && !state.replayingBuffer) notify('Claude needs your OK', `${currentTitle()}: ${event.toolName}`);
      break;
    case 'turn-end':
      state.lastActivity = Date.now();
      for (const key of state.lanes.keys()) sealStream(key);
      // A stop already said "Stopped."; the SDK's matching error result adds nothing.
      if (event.text && !state.stopping) addNotice(event.text, event.isError ? 'error' : 'info');
      state.stopping = false;
      // The SDK reports the chat's running total; the footer shows this turn's share.
      if (typeof event.costUsd === 'number') {
        const turnCost = Math.max(0, event.costUsd - state.lastCost);
        state.lastCost = event.costUsd;
        state.totalCost = event.lifetimeCostUsd ?? event.costUsd;
        addTurnFooter({ ...event, costUsd: turnCost });
        if (!event.spent) {
          recordSpend(turnCost, event.usage, {
            kind: 'chat', model: state.model, chatKey: state.activeSessionId ? `${state.activeProfileId || state.profileId}:${state.activeSessionId}` : null, title: currentTitle(),
          });
        }
        renderSpend();
      } else {
        addTurnFooter(event);
      }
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
        break;
      }
      setBusy(false);
      refreshSessions();
      refreshContextUsage();
      break;
    case 'notice':
      addNotice(event.text, event.level || 'info');
      break;
    case 'error':
      addNotice(event.text, 'error');
      setBusy(false);
      break;
    case 'closed':
      setBusy(false);
      state.conversationId = null;
      // The CLI process ended (an error, a crash, a sleep). The next message
      // must resume this chat, not start a blank one that has lost the thread.
      if (state.activeSessionId) state.pendingResume = state.activeSessionId;
      renderStatusLine();
      break;
    case 'stderr':
      console.warn('[cli]', event.text);
      break;
    default:
      break;
  }
}

bridge.onConversationEvent(routeConversationEvent);

bridge.onMenuCommand((command) => {
  if (command === 'review-stale') promptStale({ manual: true });
  if (command === 'show-archived') toggleArchived();
  if (command === 'new-chat') newChat({ keepFolder: true });
  else if (command === 'pick-folder') pickFolder();
  else if (command === 'interrupt') stop();
  else if (command === 'toggle-sidebar') toggleSidebar();
  else if (command === 'toggle-panel') togglePanel();
  else if (command === 'toggle-theme') toggleTheme();
  else if (command === 'follow-system-theme') followSystemTheme();
  else if (command === 'mode-recent') setSidebarMode('recent');
  else if (command === 'mode-project') setSidebarMode('project');
  else if (command === 'mode-group') setSidebarMode('group');
  else if (command === 'providers') openProviders(state.profileId);
  else if (command === 'compress-archived') compressSessions(state.sessions.filter(isArchived));
  else if (command === 'worktrees') openWorktrees();
  else if (command === 'collapse-sidebar') collapseSidebar();
  else if (command === 'expand-groups') expandGroups();
  else if (command === 'collapse-steps') setTranscriptOpen(false);
  else if (command === 'expand-steps') setTranscriptOpen(true);
  else if (command === 'compact') compactChat();
  else if (command === 'focus-input') dom.input.focus();
  else if (command === 'search-chats') {
    dom.sessionSearch.focus();
    dom.sessionSearch.select();
  } else if (command === 'shortcuts') openShortcuts();
});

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

function togglePanel() {
  const hidden = dom.app.classList.toggle('panel-hidden');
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
dom.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    send();
  }
});
dom.permissionMode.addEventListener('change', renderStatusLine);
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
dom.compactAtSelect.addEventListener('change', (e) => {
  state.compactAt = e.target.value ? Number(e.target.value) : null;
  bridge.setPrefs({ compactAt: state.compactAt });
  maybeNudgeCompact();
});
dom.subagentUseSelect.addEventListener('change', (e) => {
  bridge.setPrefs({ subagentUse: e.target.value });
});
dom.subagentsWaitSelect.addEventListener('change', (e) => {
  bridge.setPrefs({ subagentsWait: e.target.value === 'wait' });
});
dom.coldCompactSelect.addEventListener('change', (e) => {
  state.coldCompact = e.target.value === 'on';
  bridge.setPrefs({ coldCompact: state.coldCompact });
});
dom.topicCheckSelect.addEventListener('change', (e) => {
  state.topicCheck = e.target.value;
  bridge.setPrefs({ topicCheck: state.topicCheck });
});
dom.autoReviewSelect.addEventListener('change', (e) => {
  state.autoReview = e.target.value;
  bridge.setPrefs({ autoReview: state.autoReview });
});
dom.subagentSelect.addEventListener('change', (e) => {
  state.subagentModel = e.target.value;
  bridge.setPrefs({ subagentModel: state.subagentModel });
});
dom.modelSelect.addEventListener('focus', loadModels);
dom.shortcutsBtn.addEventListener('click', () => openShortcuts());
dom.keepAwake.addEventListener('click', async () => {
  const result = await bridge.keepAwake({ on: !state.keepAwake });
  state.keepAwake = Boolean(result.on);
  dom.keepAwake.classList.toggle('on', state.keepAwake);
  dom.keepAwake.setAttribute('aria-checked', String(state.keepAwake));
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
el('fold-btn').addEventListener('click', (e) => setTranscriptOpen(e.altKey));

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
dom.permissionMode.addEventListener('change', async (e) => {
  const before = state.permissionMode;
  const mode = e.target.value;
  if (state.conversationId) {
    const r = await bridge.setPermissionMode({ conversationId: state.conversationId, mode });
    if (!r.ok) {
      // Put the picker back: it must show the mode the chat really runs in.
      dom.permissionMode.value = before;
      renderStatusLine();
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
  state.groups = normalizeGroups(boot.groups || []);
  state.collapsedGroups = new Set(boot.collapsedGroups || []);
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
  state.compactAt = boot.compactAt === undefined ? 200000 : boot.compactAt;
  state.subagentModel = boot.subagentModel || 'auto';
  state.autoReview = boot.autoReview || 'turn';
  state.topicCheck = boot.topicCheck || 'on';
  state.coldCompact = boot.coldCompact !== false;
  state.permissionMode = boot.permissionMode || 'default';
  dom.permissionMode.value = state.permissionMode;
  renderStatusLine();
  dom.subagentsWaitSelect.value = boot.subagentsWait === false ? 'background' : 'wait';
  dom.subagentUseSelect.value = boot.subagentUse || 'needed';
  dom.coldCompactSelect.value = state.coldCompact ? 'on' : 'off';
  dom.topicCheckSelect.value = state.topicCheck;
  dom.autoReviewSelect.value = state.autoReview;
  const compactValue = state.compactAt ? String(state.compactAt) : '';
  // A size set by hand in prefs.json gets its own entry rather than showing the wrong one.
  if (![...dom.compactAtSelect.options].some((o) => o.value === compactValue)) {
    dom.compactAtSelect.add(new Option(`${formatTokens(state.compactAt)} tokens`, compactValue), 0);
  }
  dom.compactAtSelect.value = compactValue;
  dom.subagentSelect.value = state.subagentModel;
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
  layoutPanes();
  if (boot.keepAwake) {
    const result = await bridge.keepAwake({ on: true });
    state.keepAwake = Boolean(result.on);
    dom.keepAwake.classList.toggle('on', state.keepAwake);
    dom.keepAwake.setAttribute('aria-checked', String(state.keepAwake));
  }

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

  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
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
