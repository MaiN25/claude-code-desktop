'use strict';
/** Electron main process: window, menu, and the IPC surface the renderer drives. */

const { app, BrowserWindow, ipcMain, dialog, Menu, nativeImage, shell, powerSaveBlocker } = require('electron');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Set before the first window or menu is built: macOS reads the app name for the
// menu bar, the dock tile and the About box at that point.
app.setName('Claude Code');

// Test runs (npm run smoke) point the app at a throwaway data folder, so
// they never read or write your prefs, providers, drafts or process list.
if (process.env.CCD_USER_DATA) app.setPath('userData', process.env.CCD_USER_DATA);

/**
 * Opened from Finder or the Dock, a macOS app gets launchd's PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), not the shell's. The CLI and everything it
 * starts inherit it, so `npx`-based MCP servers, hooks and `#!/usr/bin/env node`
 * scripts fail to find Homebrew tools. Ask the login shell once and merge.
 */
function adoptShellPath() {
  if (process.platform !== 'darwin') return;
  const shellBin = process.env.SHELL || '/bin/zsh';
  const mark = '__CCD_PATH__';
  try {
    const out = execFileSync(shellBin, ['-ilc', `printf '${mark}%s${mark}' "$PATH"`], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const found = out.split(mark)[1];
    if (!found) return;
    const merged = [...new Set([...found.split(':'), ...(process.env.PATH || '').split(':')])].filter(Boolean);
    process.env.PATH = merged.join(':');
  } catch (err) {
    console.error('[path] could not read the login shell PATH:', err.message);
  }
}
adoptShellPath();

const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'claude-icon.png');

const profilesApi = require('./profiles');
const { profileHealth, ProfileError } = profilesApi;
const profileList = () => profilesApi.listProfiles();
const sessions = require('./sessions');
const links = require('./links');
const watch = require('./watch');
const desktopGroups = require('./desktop-groups');
const { Conversation } = require('./runner');
const subagents = require('./subagents');
const review = require('./review');
const toolStore = require('./tool-store');
const procs = require('./procs');
const archive = require('./archive');
const worktrees = require('./worktrees');
const platform = require('./platform');
const { claudeBinary } = require('./cli-binary');
// Shared with the renderer, which shows the same keys in its hints.
const Shortcuts = require('../renderer/shortcuts');

/** True when a chat with this session id is running in this window. */
const sessionRunning = (sessionId) => [...conversations.values()].some((c) => c.sessionId === sessionId && !c.disposed);

/* ---------------------- sub-agent results cache ---------------------- */

// Titles and summaries a sub-agent wrote, by `profileId:sessionId`. Kept here,
// not written into Claude Code's own session store.
const AI_NOTES_FILE = () => path.join(app.getPath('userData'), 'ai-notes.json');
let aiNotes = null;
function notes() {
  if (!aiNotes) {
    try {
      aiNotes = JSON.parse(fs.readFileSync(AI_NOTES_FILE(), 'utf8'));
    } catch {
      aiNotes = {};
    }
  }
  return aiNotes;
}
function saveNote(key, note) {
  notes()[key] = { ...notes()[key], ...note, at: Date.now() };
  try {
    fs.writeFileSync(AI_NOTES_FILE(), JSON.stringify(aiNotes));
  } catch (err) {
    console.error('[ai-notes] save failed:', err.message);
  }
}

/**
 * S1, in the background: title the few recent chats that still have none.
 * Older chats keep their first prompt as title; a failed attempt is not
 * retried for a day, so a refresh never turns into a loop of paid calls.
 */
const titling = new Set();
const TITLE_RECENT_MS = 14 * 24 * 3600 * 1000;
const TITLE_RETRY_MS = 24 * 3600 * 1000;
function titleUntitled(list) {
  const now = Date.now();
  const todo = list
    .filter((s) => s.titleSource === 'prompt' && now - (s.lastModified || 0) < TITLE_RECENT_MS)
    .filter((s) => {
      const note = notes()[`${s.profileId}:${s.sessionId}`];
      return !note?.title && !(note?.titleFailedAt && now - note.titleFailedAt < TITLE_RETRY_MS);
    })
    .filter((s) => !titling.has(`${s.profileId}:${s.sessionId}`))
    .slice(0, 3);
  for (const s of todo) {
    const key = `${s.profileId}:${s.sessionId}`;
    titling.add(key);
    sessions
      .openingExcerpt(s.profileId, s.sessionId)
      .then((excerpt) => (excerpt ? subagents.titleChat({ profileId: s.profileId, excerpt }) : null))
      .then((r) => {
        if (!r?.title) {
          saveNote(key, { titleFailedAt: Date.now() });
          return;
        }
        saveNote(key, { title: r.title, summary: r.summary });
        send('spend', { usd: r.costUsd });
        send('sessions:changed');
      })
      .catch((err) => {
        saveNote(key, { titleFailedAt: Date.now() });
        console.error('[titles]', err.message);
      })
      .finally(() => titling.delete(key));
  }
}

/** conversationId -> Conversation */
const conversations = new Map();
let mainWindow = null;

const PREFS_FILE = () => path.join(app.getPath('userData'), 'prefs.json');

function loadPrefs() {
  try {
    return JSON.parse(fs.readFileSync(PREFS_FILE(), 'utf8'));
  } catch {
    return {};
  }
}

function savePrefs(patch) {
  const next = { ...loadPrefs(), ...patch };
  try {
    fs.mkdirSync(path.dirname(PREFS_FILE()), { recursive: true });
    fs.writeFileSync(PREFS_FILE(), JSON.stringify(next, null, 2));
  } catch (err) {
    console.error('[prefs] save failed:', err.message);
  }
  return next;
}

function isWebUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function createWindow() {
  const prefs = loadPrefs();
  mainWindow = new BrowserWindow({
    width: prefs.windowWidth || 1180,
    height: prefs.windowHeight || 820,
    minWidth: 760,
    minHeight: 520,
    title: 'Claude Code',
    // macOS: content under the title bar, traffic lights inset. Elsewhere the
    // standard frame, since a hidden one has no window controls.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : { autoHideMenuBar: true }),
    backgroundColor: '#1a1917',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only uses contextBridge and ipcRenderer, which a sandboxed
      // preload still gets.
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // A drag fires dozens of resize events a second; write the size once it settles.
  let resizeTimer = null;
  mainWindow.on('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const [w, h] = mainWindow.getSize();
      savePrefs({ windowWidth: w, windowHeight: h });
    }, 400);
  });

  mainWindow.on('close', (event) => {
    if (!okToStopChats('Close')) event.preventDefault();
  });

  mainWindow.on('closed', () => {
    stopConfirmed = false;
    mainWindow = null;
  });

  // Links open in the real browser, never inside the app shell, and only web
  // links: a file:, smb: or custom-scheme URL would launch a local handler.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // The window only ever shows index.html. A link that slips past the
  // renderer's click handler must not replace the app with a web page.
  // Electron shows no menu on right-click by default. The sidebar rows have
  // their own; everywhere else gets the usual text menu.
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const items = textMenu(params, mainWindow.webContents);
    if (items.length) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (isWebUrl(url)) shell.openExternal(url);
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** Stops the history watcher when the app quits. */
let stopWatching = null;

/** Which sidebar grouping the View menu shows as chosen. */
let sidebarMode = 'recent';
/** Whether the View menu shows Archived as currently shown. */
let archivedShown = false;
/** While the shortcuts sheet records a key press, no menu key may fire. */
let recordingKeys = false;

function buildMenu() {
  const mac = process.platform === 'darwin';
  if (recordingKeys) {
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
        ...(mac ? [] : [{ type: 'separator' }, providers, shortcuts, { type: 'separator' }, { role: 'quit' }]),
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
        item('mode-recent', 'Recent', { type: 'radio', checked: sidebarMode === 'recent' }),
        item('mode-project', 'By Project', { type: 'radio', checked: sidebarMode === 'project' }),
        item('mode-group', 'Groups', { type: 'radio', checked: sidebarMode === 'group' }),
        { type: 'separator' },
        item('collapse-sidebar', 'Collapse All in Sidebar'),
        item('expand-groups', 'Expand All Groups'),
        item('collapse-steps', 'Collapse All Steps'),
        item('expand-steps', 'Expand All Steps'),
        { type: 'separator' },
        item('review-stale', 'Review Inactive Chats…'),
        item('compress-archived', 'Compress Archived Chats…'),
        item('worktrees', 'Clean Up Worktrees…'),
        item('show-archived', 'Show Archived Chats', { type: 'checkbox', checked: archivedShown }),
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

/* ------------------------------- IPC ------------------------------- */

/**
 * Cost settings, with their defaults. compactAt null keeps Claude Code's own
 * window, which a settings.json may have raised to 1M tokens.
 */
function costPrefs(prefs) {
  return {
    compactAt: 'compactAt' in prefs ? prefs.compactAt : 200_000,
    subagentModel: prefs.subagentModel || 'auto',
    advancedTools: Boolean(prefs.advancedTools),
    autoReview: prefs.autoReview || 'turn',
    // 'on' | 'push' (also after a push) | 'off'; older prefs stored true/false.
    topicCheck: prefs.topicCheck === false ? 'off' : ['on', 'push', 'off'].includes(prefs.topicCheck) ? prefs.topicCheck : 'on',
    coldCompact: prefs.coldCompact !== false,
    // The last mode chosen; Bypass is never restored at launch.
    permissionMode: ['default', 'acceptEdits', 'auto', 'plan'].includes(prefs.permissionMode) ? prefs.permissionMode : 'default',
    subagentsWait: prefs.subagentsWait !== false,
    subagentUse: ['needed', 'free', 'off'].includes(prefs.subagentUse) ? prefs.subagentUse : 'needed',
  };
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
    const shown = text.length > 24 ? `${text.slice(0, 24)}…` : text;
    items.push({ label: `Look Up “${shown}”`, click: () => contents.showDefinitionForSelection() });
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
    items.push({ label: 'Copy Link', click: () => require('electron').clipboard.writeText(linkURL) });
  }
  if (items.length && items[items.length - 1].type === 'separator') items.pop();
  return items;
}

/**
 * Something the app cannot run without on this computer, as { reason, remedy },
 * or null. On Windows Claude Code needs Git Bash for its shell tool.
 */
let gitBashChecked;
function setupProblem() {
  if (process.platform !== 'win32') return null;
  if (gitBashChecked === undefined) gitBashChecked = platform.gitBashPath();
  if (gitBashChecked) {
    // Claude Code finds a standard install itself; this covers the rest.
    process.env.CLAUDE_CODE_GIT_BASH_PATH ||= gitBashChecked;
    return null;
  }
  return {
    reason: 'Claude Code needs Git for Windows, and it was not found.',
    remedy: 'Install Git for Windows from git-scm.com, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe, then restart the app.',
  };
}

function fail(err) {
  const payload = { ok: false, error: err?.message || String(err) };
  if (err instanceof ProfileError && err.remedy) payload.remedy = err.remedy;
  return payload;
}

ipcMain.handle('app:bootstrap', async () => {
  // A reload while the shortcuts sheet was recording must not leave the menu off.
  if (recordingKeys) {
    recordingKeys = false;
    buildMenu();
  }
  const prefs = loadPrefs();
  return {
    ok: true,
    profiles: profileHealth(),
    model: prefs.model || null,
    // Medium unless chosen otherwise: most chat turns do not need deep thinking.
    effort: 'effort' in prefs ? prefs.effort : 'medium',
    ...costPrefs(prefs),
    chatModels: prefs.chatModels && typeof prefs.chatModels === 'object' ? prefs.chatModels : {},
    chatTools: prefs.chatTools && typeof prefs.chatTools === 'object' ? prefs.chatTools : {},
    home: os.homedir(),
    platform: process.platform,
    setupProblem: setupProblem(),
    lastProfile: prefs.lastProfile || null,
    lastCwd: prefs.lastCwd && fs.existsSync(prefs.lastCwd) ? prefs.lastCwd : os.homedir(),
    sidebarHidden: Boolean(prefs.sidebarHidden),
    panelHidden: Boolean(prefs.panelHidden),
    sidebarMode: prefs.sidebarMode || 'recent',
    collapsedProjects: prefs.collapsedProjects || [],
    collapsedParents: prefs.collapsedParents || [],
    groups: Array.isArray(prefs.groups) ? prefs.groups : [],
    collapsedGroups: prefs.collapsedGroups || [],
    showArchived: Boolean(prefs.showArchived),
    openRows: prefs.openRows || [],
    archived: prefs.archived || [],
    pinned: prefs.pinned || [],
    forks: prefs.forks && typeof prefs.forks === 'object' ? prefs.forks : {},
    shortcuts: Shortcuts.sanitizeOverrides(prefs.shortcuts),
    mcpOff: prefs.mcpOff && typeof prefs.mcpOff === 'object' ? prefs.mcpOff : {},
    spend: prefs.spend && typeof prefs.spend === 'object' ? prefs.spend : {},
    desktopArchiveSeen: prefs.desktopArchiveSeen || [],
    desktopGroupsSeen: prefs.desktopGroupsSeen || [],
    archiveDecisions: prefs.archiveDecisions || {},
    sidebarWidth: prefs.sidebarWidth || null,
    panelWidth: prefs.panelWidth || null,
    theme: prefs.theme || 'system',
    keepAwake: Boolean(prefs.keepAwake),
  };
});

/* ------------------------------ providers ------------------------------ */

const providersPayload = () => ({
  ok: true,
  providers: profilesApi.describeProviders(),
  health: profileHealth(),
  types: profilesApi.TYPES,
  unlinkedDirs: profilesApi.discoverConfigDirs(),
});

ipcMain.handle('providers:list', () => providersPayload());

ipcMain.handle('providers:save', (_e, input) => {
  try {
    const id = profilesApi.saveProvider(input || {});
    send('sessions:changed');
    return { ...providersPayload(), id };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('providers:delete', (_e, { id }) => {
  try {
    profilesApi.deleteProvider(id);
    send('sessions:changed');
    return providersPayload();
  } catch (err) {
    return fail(err);
  }
});

/** Read field suggestions from an existing KEY=VALUE env file you pick. */
ipcMain.handle('providers:import-env', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import provider settings from an env file',
    properties: ['openFile', 'showHiddenFiles'],
    defaultPath: os.homedir(),
  });
  if (result.canceled || !result.filePaths.length) return { ok: false };
  try {
    return { ok: true, ...profilesApi.parseEnvFile(fs.readFileSync(result.filePaths[0], 'utf8')) };
  } catch (err) {
    return fail(err);
  }
});

/** Open Terminal on `claude auth login` for a subscription provider's config folder. */
ipcMain.handle('providers:sign-in', (_e, { id }) => {
  const provider = profilesApi.getProvider(id);
  if (!provider) return { ok: false };
  const dir = profilesApi.configDirOf(provider);
  // Windows has no `claude` on PATH unless the CLI was installed separately;
  // the copy bundled with the app does the same sign-in.
  const exe = process.platform === 'win32' ? claudeBinary() || 'claude' : 'claude';
  const command = platform.openSignInTerminal({ configDir: dir, isDefault: dir === profilesApi.DEFAULT_CONFIG_DIR, exe });
  return { ok: true, command };
});

/* ---------------------------- compressed archive ---------------------------- */

ipcMain.handle('archive:list', () => ({ ok: true, items: archive.listCompressed() }));

ipcMain.handle('archive:compress', async (_e, { items } = {}) => {
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (sessionRunning(item.sessionId)) {
      results.push({ key: `${item.profileId}:${item.sessionId}`, ok: false, error: 'It is open; close it first.' });
      continue;
    }
    try {
      results.push({ key: `${item.profileId}:${item.sessionId}`, ok: true, ...(await archive.compressChat(item)) });
    } catch (err) {
      results.push({ key: `${item.profileId}:${item.sessionId}`, ok: false, error: err.message });
    }
  }
  send('sessions:changed');
  return { ok: true, results, items: archive.listCompressed() };
});

ipcMain.handle('archive:restore', async (_e, { key }) => {
  try {
    const entry = await archive.restoreChat(key);
    send('sessions:changed');
    return { ok: true, entry, items: archive.listCompressed() };
  } catch (err) {
    return fail(err);
  }
});

/* --------------------------------- worktrees --------------------------------- */

ipcMain.handle('worktrees:scan', async () => {
  try {
    const list = await sessions.listAll({ limit: 300 });
    const running = new Set([...conversations.values()].filter((c) => !c.disposed).map((c) => c.cwd));
    return { ok: true, ...(await worktrees.scan(list, { running })) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('worktrees:remove', async (_e, { items, deleteBranches } = {}) => {
  try {
    return { ok: true, results: await worktrees.remove(items || [], { deleteBranches: Boolean(deleteBranches) }) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('app:badge', (_e, { text } = {}) => {
  if (process.platform === 'darwin' && app.dock) app.dock.setBadge(String(text || ''));
  return { ok: true };
});

ipcMain.handle('app:focus', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  return { ok: true };
});

ipcMain.handle('prefs:set', (_e, patch) => {
  const shortcutsChanged = Boolean(patch && 'shortcuts' in patch);
  if (shortcutsChanged) patch = { ...patch, shortcuts: Shortcuts.sanitizeOverrides(patch.shortcuts) };
  const prefs = savePrefs(patch || {});
  if (shortcutsChanged) buildMenu();
  // The tick must follow the sidebar's own control, not only the menu's clicks,
  // or the two disagree about which grouping is showing.
  const nextMode = patch && patch.sidebarMode;
  const nextArchived = patch && typeof patch.showArchived === 'boolean' ? patch.showArchived : null;
  if ((nextMode && nextMode !== sidebarMode) || (nextArchived !== null && nextArchived !== archivedShown)) {
    if (nextMode) sidebarMode = nextMode;
    if (nextArchived !== null) archivedShown = nextArchived;
    buildMenu();
  }
  return { ok: true, prefs };
});

// The shortcuts sheet is listening for keys: the menu stands down so ⌘N records instead of opening a chat.
ipcMain.handle('shortcuts:recording', (_e, { on } = {}) => {
  recordingKeys = Boolean(on);
  buildMenu();
  return { ok: true };
});

ipcMain.handle('desktop:groups', () => {
  try {
    return { ok: true, groups: desktopGroups.readDesktopGroups() };
  } catch (err) {
    console.error('[desktop-groups]', err.message);
    return { ok: false, groups: [], error: err.message };
  }
});

ipcMain.handle('sessions:list', async (_e, opts) => {
  try {
    const list = await sessions.listAll(opts || {});
    for (const s of list) {
      const note = notes()[`${s.profileId}:${s.sessionId}`];
      if (!note) continue;
      if (note.summary) s.aiSummary = note.summary;
      if (s.titleSource === 'prompt' && note.title) s.title = note.title;
    }
    if (loadPrefs().autoTitles !== false) titleUntitled(list);
    return { ok: true, sessions: list };
  } catch (err) {
    return fail(err);
  }
});

/** Spend per day from Claude Code's own cost records, with a cache of parsed files. */
let spendCache = null;
const SPEND_CACHE_FILE = () => path.join(app.getPath('userData'), 'spend-index.json');
ipcMain.handle('spend:history', async () => {
  try {
    if (!spendCache) {
      try {
        spendCache = JSON.parse(fs.readFileSync(SPEND_CACHE_FILE(), 'utf8'));
      } catch {
        spendCache = {};
      }
    }
    const days = await sessions.spendHistory(profilesApi.listProfiles().map((p) => p.id), { days: 31, cache: spendCache });
    fs.writeFile(SPEND_CACHE_FILE(), JSON.stringify(spendCache), () => {});
    return { ok: true, days };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('spend:chat', async (_e, { profileId, sessionId }) => {
  try {
    return { ok: true, cost: await sessions.savedCostState(profileId, sessionId) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('sessions:transcript', async (_e, { profileId, sessionId }) => {
  try {
    return { ok: true, turns: await sessions.transcript(profileId, sessionId) };
  } catch (err) {
    return fail(err);
  }
});

/**
 * Parent/child session links for every profile. Kept separate from
 * `sessions:list` so the sidebar paints immediately and re-nests once the
 * transcript scan (a couple of seconds cold, cached after) returns.
 */
ipcMain.handle('sessions:tree', async () => {
  const tree = { parents: [], childToParent: [], liveStatus: [] };
  const seenDirs = new Set();
  for (const { id: profileId, configDir } of profileList()) {
    if (seenDirs.has(configDir)) continue;
    seenDirs.add(configDir);
    try {
      const list = await sessions.listForProfile(profileId, { limit: 300 });
      const result = await links.hierarchy(profileId, list);
      for (const parent of result.parents) tree.parents.push({ profileId, ...parent });
      for (const pair of result.childToParent) tree.childToParent.push({ profileId, ...pair });
      for (const live of result.liveStatus) tree.liveStatus.push({ profileId, ...live });
    } catch (err) {
      console.error(`[tree] ${profileId} failed:`, err.message);
    }
  }
  return { ok: true, tree };
});

ipcMain.handle('sessions:tool-count', async (_e, { profileId, sessionId } = {}) => {
  try {
    const count = await links.toolCount(profileId, sessionId);
    return { ok: true, count };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('sessions:subagents', async (_e, { profileId, sessionId }) => {
  try {
    return { ok: true, index: await sessions.subagentIndex(profileId, sessionId) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('sessions:subagent-transcript', async (_e, { profileId, sessionId, agentId }) => {
  try {
    return { ok: true, turns: await sessions.subagentTranscript(profileId, sessionId, agentId) };
  } catch (err) {
    return fail(err);
  }
});

/** S1 on demand: a one-line summary of a chat, cached. */
ipcMain.handle('subagent:summarize', async (_e, { profileId, sessionId }) => {
  try {
    const excerpt = await sessions.openingExcerpt(profileId, sessionId, { maxChars: 4000 });
    if (!excerpt) return { ok: false, error: 'Nothing to summarize in this chat yet.' };
    const r = await subagents.titleChat({ profileId, excerpt });
    saveNote(`${profileId}:${sessionId}`, { title: r.title, summary: r.summary });
    return { ok: true, ...r };
  } catch (err) {
    return fail(err);
  }
});

/** S2: a read-only review of one diff, run in the chat's folder. */
let reviews = null;
ipcMain.handle('subagent:review', async (_e, { profileId, cwd, filePath, diff, snippets, whole, fresh }) => {
  try {
    reviews ||= review.reviewCache(path.join(app.getPath('userData'), 'reviews.json'));
    const full = String(diff);
    const text = full.slice(0, 40_000);
    const dir = existingDir(cwd);
    const excerpt = whole ? '' : review.excerptFor(filePath, dir, Array.isArray(snippets) ? snippets : []);
    // Keyed on the whole diff and the file around it: the same change reviewed
    // again costs nothing, but a change to the code around it is reviewed anew.
    const key = `${full}\0${excerpt}`;
    const cached = fresh ? null : reviews.get(filePath, key);
    if (cached) return { ok: true, text: cached.text, costUsd: 0, partial: Boolean(cached.partial), cached: true };
    const r = await subagents.reviewDiff({ profileId, cwd: dir, filePath, diff: text, excerpt, whole: Boolean(whole) });
    if (r.text && !r.partial) reviews.set(filePath, key, { text: r.text, costUsd: r.costUsd });
    return { ok: true, ...r };
  } catch (err) {
    return fail(err);
  }
});

/** S3 step 1: keyword search over listed chats, no model, no tokens. */
let searchAbort = null;
ipcMain.handle('sessions:search', async (_e, { term }) => {
  searchAbort?.abort();
  searchAbort = new AbortController();
  const signal = searchAbort.signal;
  try {
    const list = await sessions.listAll({ limit: 300 });
    const hits = await sessions.searchText(list, String(term || '').trim(), { signal });
    return { ok: !signal.aborted, hits };
  } catch (err) {
    return fail(err);
  }
});

/** S3 step 2: a Haiku sub-agent ranks the keyword hits for a question. */
ipcMain.handle('subagent:rank', async (_e, { profileId, question, candidates }) => {
  try {
    return { ok: true, ...(await subagents.rankSearch({ profileId: profileId || 'ai', question, candidates: (candidates || []).slice(0, 30) })) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('subagent:topic', async (_e, { profileId, title, recent, next }) => {
  try {
    const clip = (s, n) => String(s || '').slice(0, n);
    return { ok: true, ...(await subagents.topicCheck({ profileId: profileId || 'ai', title: clip(title, 200), recent: clip(recent, 1500), next: clip(next, 800) })) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('sessions:locate', async (_e, { profileId, sessionId, role, text }) => {
  try {
    return { ok: true, found: await sessions.locate(profileId, sessionId, { role, text }) };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('sessions:fork', async (_e, { profileId, sessionId, upTo, title }) => {
  try {
    const result = await sessions.fork(profileId, sessionId, { upTo, title });
    return { ok: true, sessionId: result.sessionId };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('conv:rewind-files', async (_e, { conversationId, userMessageId, dryRun }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: true, ...(await conversation.rewindFiles(userMessageId, { dryRun: Boolean(dryRun) })) };
});

ipcMain.handle('sessions:rename', async (_e, { profileId, sessionId, title }) => {
  try {
    await sessions.rename(profileId, sessionId, title);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('sessions:delete', async (_e, { profileId, sessionId }) => {
  try {
    await sessions.remove(profileId, sessionId);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
});

/**
 * A chat's folder may be gone (a deleted worktree or scratch folder). The CLI
 * cannot start in a missing directory — `spawn ENOENT` — so fall back to the
 * nearest folder above it that still exists.
 */
function existingDir(dir) {
  let at = dir || os.homedir();
  while (at && !fs.existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return os.homedir();
    at = up;
  }
  return at || os.homedir();
}

ipcMain.handle('conv:start', async (_e, { profileId, cwd, resume, permissionMode, model, effort, mcpOff, allowTools }) => {
  try {
    const wanted = cwd || os.homedir();
    const dir = existingDir(wanted);
    if (dir !== wanted) {
      send('conv:event', {
        kind: 'notice',
        level: 'warn',
        text: `This chat's folder no longer exists (${wanted}). Running in ${dir} instead.`,
      });
    }
    const conversation = new Conversation({
      profileId,
      cwd: dir,
      resume,
      permissionMode: permissionMode || 'default',
      model: model || undefined,
      effort: effort || undefined,
      ...costPrefs(loadPrefs()),
      mcpOff: Array.isArray(mcpOff) ? mcpOff.filter((n) => typeof n === 'string') : [],
      allowTools: Array.isArray(allowTools) ? allowTools.filter((n) => typeof n === 'string') : [],
      emit: (event) => send('conv:event', event),
    });
    conversations.set(conversation.id, conversation);
    const info = await conversation.start();
    savePrefs({ lastProfile: profileId, lastCwd: dir });
    return { ok: true, ...info };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('conv:send', (_e, { conversationId, text, attachments }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  try {
    const uuid = conversation.send(text, attachments || []);
    return { ok: true, uuid };
  } catch (err) {
    return fail(err);
  }
});

ipcMain.handle('conv:cancel-queued', async (_e, { conversationId, uuid }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: true, cancelled: await conversation.cancelQueued(String(uuid || '')) };
});

ipcMain.handle('conv:permission', (_e, { conversationId, requestId, decision, message, updatedInput }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  const input = updatedInput && typeof updatedInput === 'object' ? updatedInput : undefined;
  const why = typeof message === 'string' ? message.slice(0, 4000) : undefined;
  return { ok: conversation.respondToPermission(requestId, decision, why, input) };
});

ipcMain.handle('conv:sub-chat', (_e, { conversationId, requestId, choice, title }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: conversation.respondToSubChat(String(requestId || ''), choice, typeof title === 'string' ? title : undefined) };
});

ipcMain.handle('conv:interrupt', async (_e, { conversationId }) => {
  await conversations.get(conversationId)?.interrupt();
  return { ok: true };
});

ipcMain.handle('conv:permission-mode', async (_e, { conversationId, mode }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return conversation.setPermissionMode(mode);
});

ipcMain.handle('conv:model', async (_e, { conversationId, model, effort }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: await conversation.setModelAndEffort({ model, effort }) };
});

ipcMain.handle('conv:models', async (_e, { conversationId }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, models: [] };
  return { ok: true, models: await conversation.supportedModels() };
});

ipcMain.handle('conv:dispose', (_e, { conversationId }) => {
  conversations.get(conversationId)?.dispose();
  conversations.delete(conversationId);
  return { ok: true };
});

ipcMain.handle('conv:context-usage', async (_e, { conversationId, detail }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: true, usage: await conversation.getContextUsage(detail || 'summary') };
});

ipcMain.handle('conv:mcp-status', async (_e, { conversationId }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: true, servers: await conversation.mcpServerStatus() };
});

ipcMain.handle('conv:mcp-toggle', async (_e, { conversationId, name, enabled }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation || typeof name !== 'string') return { ok: false };
  return { ok: await conversation.toggleMcp(name, enabled) };
});

ipcMain.handle('conv:compact', (_e, { conversationId }) => {
  const conversation = conversations.get(conversationId);
  if (!conversation) return { ok: false, error: 'That chat is no longer running.' };
  return { ok: conversation.compact() };
});

/** Project name and git branch for the Environment section. */
ipcMain.handle('env:info', async (_e, { cwd }) => {
  const dir = cwd || os.homedir();
  const worktree = dir.search(/[\\/]\.claude[\\/]worktrees[\\/]/);
  const projectRoot = worktree > -1 ? dir.slice(0, worktree) : dir;
  const branch = await new Promise((resolve) => {
    execFile('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 4000, windowsHide: true }, (err, stdout) =>
      resolve(err ? null : stdout.trim()),
    );
  });
  return {
    ok: true,
    cwd: dir,
    projectRoot,
    projectName: path.basename(projectRoot) || projectRoot,
    parentDir: path.dirname(projectRoot),
    worktreeName: worktree > -1 ? path.basename(dir) : null,
    branch,
  };
});

/* Keeps the machine from sleeping while a long run is in flight. */
let keepAwakeId = null;
ipcMain.handle('power:keep-awake', (_e, { on }) => {
  if (on && keepAwakeId === null) {
    keepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!on && keepAwakeId !== null) {
    powerSaveBlocker.stop(keepAwakeId);
    keepAwakeId = null;
  }
  return { ok: true, on: keepAwakeId !== null };
});

ipcMain.handle('dialog:pick-folder', async (_e, { defaultPath } = {}) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath || os.homedir(),
  });
  if (result.canceled || !result.filePaths.length) return { ok: false };
  return { ok: true, path: result.filePaths[0] };
});

ipcMain.handle('dialog:pick-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
  if (result.canceled) return { ok: false };
  return { ok: true, paths: result.filePaths };
});

ipcMain.handle('shell:reveal', (_e, { target }) => {
  shell.showItemInFolder(target);
  return { ok: true };
});

/* ----------------------------- lifecycle ----------------------------- */

app.whenReady().then(() => {
  // Packaged, the dock icon comes from the bundle's icns. Run from source it
  // would otherwise be Electron's own, so set it explicitly.
  if (process.platform === 'darwin' && !app.isPackaged && app.dock) {
    try {
      app.dock.setIcon(nativeImage.createFromPath(APP_ICON));
    } catch (err) {
      console.error('[icon] dock icon failed:', err.message);
    }
  }
  // A crash or force-quit last time can leave CLI processes and their MCP
  // servers running with no window to stop them.
  toolStore.sweep(toolStore.root());
  const swept = procs.sweepOrphans();
  if (swept) console.log(`[procs] stopped ${swept} process group(s) left by a previous run`);
  const booted = loadPrefs();
  sidebarMode = booted.sidebarMode || 'recent';
  archivedShown = Boolean(booted.showArchived);
  // History changes outside this window too: a chat run in a terminal, in
  // Claude Desktop, or in a second window of this app. Watch for it instead of
  // making the user press Refresh.
  // A chat running in this window already refreshes its own row on init and
  // turn end, so its own transcript writes are not a reason to rescan.
  stopWatching = watch.watchSessions(() => send('sessions:changed'), {
    ignore: (file) => {
      for (const conversation of conversations.values()) {
        const id = conversation.sessionId;
        if (id && file.includes(id)) return true;
      }
      return false;
    },
  });
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
});

app.on('window-all-closed', () => {
  for (const conversation of conversations.values()) conversation.dispose();
  conversations.clear();
  if (process.platform !== 'darwin') app.quit();
});

/**
 * Quitting or closing the window stops every chat; ask first when some are
 * still working. Returns true when it is fine to go ahead.
 */
let stopConfirmed = false;
function okToStopChats(verb) {
  // A chat whose reply ended can still have subagents running in the background.
  const running = [...conversations.values()].filter((c) => c.working).length;
  if (!running || stopConfirmed) return true;
  const choice = dialog.showMessageBoxSync(mainWindow || undefined, {
    type: 'warning',
    buttons: [`${verb} anyway`, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `${running} chat${running === 1 ? ' is' : 's are'} still working.`,
    detail: `${verb === 'Quit' ? 'Quitting' : 'Closing the window'} stops them. Their history so far is saved and can be resumed.`,
  });
  if (choice !== 0) return false;
  stopConfirmed = true;
  return true;
}

app.on('before-quit', (event) => {
  if (!okToStopChats('Quit')) {
    event.preventDefault();
    return;
  }
  if (stopWatching) {
    stopWatching();
    stopWatching = null;
  }
  for (const conversation of conversations.values()) conversation.dispose();
  conversations.clear();
});

// Give every process group a moment to exit on its own, then kill what is left.
let reaped = false;
app.on('will-quit', (event) => {
  if (reaped || !procs.trackedCount()) return;
  event.preventDefault();
  procs.killAll(1500).finally(() => {
    reaped = true;
    procs.killAllNow();
    app.quit();
  });
});
