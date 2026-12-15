'use strict';
/**
 * The application menu and the right-click menu for text.
 *
 * Menu items carry the keyboard shortcuts, so the keys come from the person's
 * shortcut prefs (through the renderer's own `shortcuts.js`, so the menu and
 * the on-screen hints agree), and the menu is rebuilt when they change. It
 * also shows state the sidebar owns (the grouping, whether Archived is shown),
 * so the sidebar reports changes here. While the shortcuts sheet records a key
 * press the menu is taken down entirely, or ⌘N would open a chat instead of
 * being recorded.
 */

const { app, Menu, shell, clipboard } = require('electron');
// Shared with the renderer, which shows the same keys in its hints.
const Shortcuts = require('../renderer/shortcuts');
const { loadPrefs } = require('./prefs');

/** What the menu shows besides its fixed items. */
const shown = { sidebarMode: 'recent', archivedShown: false, recording: false };
let send = () => {};

/** Only web links may leave the app: a file:, smb: or custom-scheme URL would launch a local handler. */
function isWebUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function buildMenu() {
  const mac = process.platform === 'darwin';
  if (shown.recording) {
    Menu.setApplicationMenu(null);
    return;
  }
  const keys = Shortcuts.effective(loadPrefs().shortcuts, mac);
  // A menu item for a command: its label, its current keys and its message to the window.
  const item = (id, label, extra = {}) => ({
    label,
    ...(keys[id] ? { accelerator: keys[id] } : {}),
    click: () => send(`menu:${id}`),
    ...extra,
  });
  const providers = item('providers', 'Providers…');
  const syncSetup = item('sync-setup', 'Sync Setup to All Providers');
  const shortcuts = item('shortcuts', 'Keyboard Shortcuts…');
  const template = [
    // macOS keeps app items under the app's name; Windows and Linux put them
    // in File and Help, and have no Services, Hide or Zoom.
    ...(mac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            providers,
            syncSetup,
            shortcuts,
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        }]
      : []),
    {
      label: 'File',
      submenu: [
        item('new-chat', 'New Chat'),
        item('pick-folder', 'Open Folder…'),
        ...(mac ? [] : [{ type: 'separator' }, providers, syncSetup, shortcuts, { type: 'separator' }, { role: 'quit' }]),
      ],
    },
    {
      label: 'Chat',
      submenu: [
        item('interrupt', 'Stop'),
        item('compact', 'Compact Chat'),
        { type: 'separator' },
        item('focus-input', 'Go to Message Box'),
        item('search-chats', 'Search Chats'),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        item('toggle-sidebar', 'Toggle Sidebar'),
        item('toggle-panel', 'Toggle Info Panel'),
        item('toggle-theme', 'Toggle Dark Mode'),
        item('follow-system-theme', 'Follow System Appearance'),
        { type: 'separator' },
        // One radio group: Electron groups radios between separators, so these
        // three read as a single choice and show which one is current.
        item('mode-recent', 'Recent', { type: 'radio', checked: shown.sidebarMode === 'recent' }),
        item('mode-project', 'By Project', { type: 'radio', checked: shown.sidebarMode === 'project' }),
        item('mode-group', 'Groups', { type: 'radio', checked: shown.sidebarMode === 'group' }),
        { type: 'separator' },
        item('collapse-sidebar', 'Collapse All in Sidebar'),
        item('expand-groups', 'Expand All Groups'),
        item('collapse-steps', 'Collapse All Steps'),
        item('expand-steps', 'Expand All Steps'),
        { type: 'separator' },
        item('review-stale', 'Review Inactive Chats…'),
        item('compress-archived', 'Compress Archived Chats…'),
        item('worktrees', 'Clean Up Worktrees…'),
        item('show-archived', 'Show Archived Chats', { type: 'checkbox', checked: shown.archivedShown }),
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, ...(mac ? [{ role: 'zoom' }] : []), { role: 'close' }] },
    ...(mac ? [] : [{ label: 'Help', submenu: [{ role: 'about' }] }]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Change what the menu shows: `sidebarMode`, `archivedShown`, `recording`.
 * Undefined values are left alone. Rebuilds the menu, and returns true, only
 * when something changed.
 */
function setMenuState(patch) {
  let changed = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || !(key in shown) || shown[key] === value) continue;
    shown[key] = value;
    changed = true;
  }
  if (changed) buildMenu();
  return changed;
}

/** Build the menu for the first time. `sendToWindow(channel)` delivers a menu command. */
function initMenu({ sendToWindow, sidebarMode = 'recent', archivedShown = false }) {
  send = sendToWindow;
  Object.assign(shown, { sidebarMode, archivedShown });
  buildMenu();
}

/** The right-click menu for text: spelling, edit actions, look up, links. */
function textMenu(params, contents) {
  const items = [];
  const sep = () => items.length && items[items.length - 1].type !== 'separator' && items.push({ type: 'separator' });
  const { editFlags = {}, selectionText = '', isEditable, misspelledWord, dictionarySuggestions = [], linkURL } = params;
  if (isEditable && misspelledWord) {
    for (const word of dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => contents.replaceMisspelling(word) });
    if (!dictionarySuggestions.length) items.push({ label: 'No guesses found', enabled: false });
    items.push({ label: 'Learn spelling', click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord) });
    sep();
  }
  const text = selectionText.trim();
  if (text && process.platform === 'darwin') {
    const short = text.length > 24 ? `${text.slice(0, 24)}…` : text;
    items.push({ label: `Look Up “${short}”`, click: () => contents.showDefinitionForSelection() });
    sep();
  }
  if (isEditable) {
    items.push({ role: 'undo', enabled: editFlags.canUndo }, { role: 'redo', enabled: editFlags.canRedo });
    sep();
    items.push({ role: 'cut', enabled: editFlags.canCut });
  }
  if (isEditable || text) items.push({ role: 'copy', enabled: editFlags.canCopy || Boolean(text) });
  if (isEditable) items.push({ role: 'paste', enabled: editFlags.canPaste }, { role: 'pasteAndMatchStyle', enabled: editFlags.canPaste });
  if (isEditable || text) items.push({ role: 'selectAll' });
  if (linkURL && isWebUrl(linkURL)) {
    sep();
    items.push({ label: 'Open Link in Browser', click: () => shell.openExternal(linkURL) });
    items.push({ label: 'Copy Link', click: () => clipboard.writeText(linkURL) });
  }
  if (items.length && items[items.length - 1].type === 'separator') items.pop();
  return items;
}

module.exports = { buildMenu, setMenuState, initMenu, textMenu, isWebUrl };
