'use strict';
/* DOM listeners for the composer, sidebar, window and panel settings, each group as one wire* function that boot.js calls once at start-up. Also the select settings table and keep-awake toggle. Definitions only. */

/** Paste handler for the composer: images on the clipboard are saved and attached; text pastes are left alone. */
async function onPasteImages(e) {
  const images = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
  if (!images.length) return;
  e.preventDefault();
  for (const file of images) {
    const r = await bridge.saveImage({ bytes: await file.arrayBuffer(), type: file.type });
    if (r.ok) addAttachments([r.path]);
    else showBanner(r.error || 'Could not attach the pasted image.');
  }
}

function resizeInput() {
  dom.input.style.height = 'auto';
  dom.input.style.height = Math.min(dom.input.scrollHeight, 220) + 'px';
}

/**
 * The settings picked from a select in the panel. `key` names the pref, and
 * the state field too when `inState`; the bootstrap prefs already carry the defaults,
 * `write` turns the value into the option to show, `read` turns it back.
 * `custom` labels an option for a value set by hand in prefs.json.
 */
const SELECT_SETTINGS = [
  {
    el: dom.compactAtSelect,
    key: 'compactAt',
    inState: true,
    write: (v) => (v ? String(v) : ''),
    read: (s) => (s ? Number(s) : null),
    custom: (v) => `${formatTokens(v)} tokens`,
    then: () => maybeNudgeCompact(),
  },
  { el: dom.subagentSelect, key: 'subagentModel', inState: true },
  { el: dom.autoReviewSelect, key: 'autoReview', inState: true },
  { el: dom.topicCheckSelect, key: 'topicCheck', inState: true },
  {
    el: dom.coldCompactSelect,
    key: 'coldCompact',
    inState: true,
    write: (v) => (v ? 'on' : 'off'),
    read: (s) => s === 'on',
  },
  {
    el: dom.subagentsWaitSelect,
    key: 'subagentsWait',
    write: (v) => (v ? 'wait' : 'background'),
    read: (s) => s === 'wait',
  },
  { el: dom.subagentUseSelect, key: 'subagentUse' },
  {
    el: document.getElementById('auto-titles-select'),
    key: 'autoTitles',
    load: (v) => v !== false,
    write: (v) => (v ? 'on' : 'off'),
    read: (s) => s === 'on',
  },
  {
    el: document.getElementById('keep-idle-select'),
    key: 'keepIdle',
    inState: true,
    then: () => applyKeepIdle(),
  },
];

/** Start-up: each setting from the bootstrap prefs (defaults already applied) into state and onto its select. */
function loadSelectSettings(prefs) {
  for (const setting of SELECT_SETTINGS) {
    const value = prefs[setting.key];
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

function wireComposer() {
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
  dom.attachBtn.addEventListener('click', async () => {
    const result = await bridge.pickFiles();
    if (result.ok) addAttachments(result.paths);
  });
  dom.attachBtn.replaceChildren(icon('paperclip'));
}

/** Buttons and selects in the header, the info panel and the permission picker. */
function wirePanel() {
  dom.newChat.addEventListener('click', () => newChat({ keepFolder: true }));
  dom.refresh.addEventListener('click', refreshSessions);
  dom.cwdBtn.addEventListener('click', pickFolder);
  const copyCwd = async () => {
    if (!state.cwd) return;
    try {
      await navigator.clipboard.writeText(state.cwd);
    } catch {
      return;
    }
    dom.slCwd.textContent = 'Copied';
    setTimeout(() => { dom.slCwd.textContent = tilde(state.cwd); }, 1200);
  };
  dom.slCwd.addEventListener('click', copyCwd);
  dom.slCwd.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copyCwd(); } });
  dom.themeBtn.addEventListener('click', toggleTheme);
  dom.panelBtn.addEventListener('click', togglePanel);
  dom.ctxRefresh.addEventListener('click', () => refreshContextUsage('full'));
  dom.mcpRefresh.addEventListener('click', refreshConnectors);
  dom.compactBtn.addEventListener('click', compactChat);
  dom.modelSelect.addEventListener('change', (e) => chooseModel({ model: e.target.value }));
  dom.effortSelect.addEventListener('change', (e) => chooseModel({ effort: e.target.value }));
  dom.modelSelect.addEventListener('focus', loadModels);
  for (const setting of SELECT_SETTINGS) {
    setting.el.addEventListener('change', (e) => {
      const value = setting.read ? setting.read(e.target.value) : e.target.value;
      if (setting.inState) state[setting.key] = value;
      bridge.setPrefs({ [setting.key]: value });
      setting.then?.();
    });
  }
  dom.keepAwake.addEventListener('click', async () => {
    const result = await bridge.keepAwake({ on: !state.keepAwake });
    renderKeepAwake(result.on);
    bridge.setPrefs({ keepAwake: state.keepAwake });
  });
  document.getElementById('permission-rules').addEventListener('click', () => openPermissions());
  dom.permissionMode.addEventListener('change', onPermissionModeChange);
}

async function onPermissionModeChange(e) {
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
}

function wireSidebar() {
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
  renderFoldBtn();
}

function wireWindow() {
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
  wireFileDrop();
  document.addEventListener('click', (e) => {
    const anchor = e.target.closest?.('a[href^="http"]');
    if (!anchor) return;
    e.preventDefault();
    window.open(anchor.href, '_blank');
  });
}

/** Drag and drop onto the window attaches files. */
function wireFileDrop() {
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
    const files = [...(e.dataTransfer?.files || [])];
    const paths = files.map((f) => bridge.pathForFile(f)).filter(Boolean);
    if (paths.length) addAttachments(paths);
    if (paths.length < files.length) showBanner('Some dropped items have no file on this computer (dragged from a browser?), so they were not attached.');
  });
  dom.input.addEventListener('paste', onPasteImages);
}
