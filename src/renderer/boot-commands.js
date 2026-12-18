'use strict';
/* What the menu commands and a few pane buttons do: the MENU_COMMANDS table, folder picking, stop, and the sidebar/panel/fold toggles. Definitions only; boot.js hooks the table up to the menu. */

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
  'claude-settings': () => openClaudeSettings(),
  shortcuts: () => openShortcuts(),
};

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

/** The one path that changes sidebar grouping, from the control or the menu. */
function setSidebarMode(mode) {
  if (!mode || mode === state.sidebarMode) return;
  state.sidebarMode = mode;
  bridge.setPrefs({ sidebarMode: mode });
  renderSessions();
}
