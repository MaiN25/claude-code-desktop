'use strict';
/**
 * Electron main process: the window and the app's lifecycle. It holds the
 * running chats (`conversations`) and wires up the menu (menu.js) and the IPC
 * channels (ipc/*.js), which get these through one shared context.
 */

const { app, BrowserWindow, dialog, Menu, nativeImage, shell } = require('electron');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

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

const { setWaitingBadge } = require('./platform');
const procs = require('./procs');
const toolStore = require('./tool-store');
const watch = require('./watch');
const { loadPrefs, savePrefs } = require('./prefs');
const { initMenu, textMenu, isWebUrl } = require('./menu');

/** conversationId -> Conversation */
const conversations = new Map();
let mainWindow = null;
/** Stops the history watcher when the app quits. */
let stopWatching = null;

const INDEX_HTML = path.join(__dirname, '..', 'renderer', 'index.html');

/** Stop every running chat and forget it. */
function disposeAll() {
  for (const conversation of conversations.values()) conversation.dispose();
  conversations.clear();
}

/**
 * Whether a navigation is the window's own page loading again (View → Reload,
 * ⌘R, a crash reload): main frame, a new document, index.html. A link can
 * reach this before will-navigate refuses it, so only the app's page counts.
 */
function isPageLoad(details) {
  if (!details?.isMainFrame || details.isSameDocument) return false;
  try {
    const target = new URL(details.url);
    return target.protocol === 'file:' && target.pathname === pathToFileURL(INDEX_HTML).pathname;
  } catch {
    return false;
  }
}

const WINDOW_BASE = {
  minWidth: 760,
  minHeight: 520,
  title: 'Claude Code',
  backgroundColor: '#1a1917',
  // macOS: content under the title bar, traffic lights inset. Elsewhere the
  // standard frame, since a hidden one has no window controls.
  ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : { autoHideMenuBar: true }),
  webPreferences: {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    // The preload only uses contextBridge and ipcRenderer, which a sandboxed
    // preload still gets.
    sandbox: true,
  },
};

/** Remember the window size, writing it once a drag settles (it fires dozens of resize events a second). */
function saveSizeOnResize(win) {
  let timer = null;
  win.on('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (win.isDestroyed()) return;
      const [windowWidth, windowHeight] = win.getSize();
      savePrefs({ windowWidth, windowHeight });
    }, 400);
  });
}

/** Keep the window on index.html, and send web links to the real browser. */
function keepToAppPage(contents) {
  // Only web links: a file:, smb: or custom-scheme URL would launch a local handler.
  const openInBrowser = (url) => isWebUrl(url) && shell.openExternal(url);
  contents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });
  // A link that slips past the renderer's click handler must not replace the app with a web page.
  contents.on('will-navigate', (event, url) => {
    event.preventDefault();
    openInBrowser(url);
  });
  // A new page knows none of the chats the old one started: stop them, or
  // their CLIs run unseen until quit, some blocked on a permission answer.
  contents.on('did-start-navigation', (details) => {
    if (conversations.size && isPageLoad(details)) disposeAll();
  });
  // Electron shows no menu on right-click by default. The sidebar rows have
  // their own; everywhere else gets the usual text menu.
  contents.on('context-menu', (_event, params) => {
    const items = textMenu(params, contents);
    if (items.length) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });
}

function createWindow() {
  const prefs = loadPrefs();
  mainWindow = new BrowserWindow({ ...WINDOW_BASE, width: prefs.windowWidth || 1180, height: prefs.windowHeight || 820 });
  mainWindow.loadFile(INDEX_HTML);
  keepToAppPage(mainWindow.webContents);
  saveSizeOnResize(mainWindow);
  mainWindow.on('close', (event) => {
    if (!okToStopChats('Close')) event.preventDefault();
  });
  mainWindow.on('closed', () => {
    stopConfirmed = false;
    mainWindow = null;
    setWaitingBadge(null, 0, { app }); // the Dock keeps a badge after its window is gone
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/* ------------------------------- IPC ------------------------------- */

// What every IPC area shares: the running chats and the way to the window.
const context = { conversations, send, window: () => mainWindow };
for (const area of [
  require('./ipc/app'),
  require('./ipc/providers'),
  require('./ipc/sessions'),
  require('./ipc/conv'),
  require('./ipc/housekeeping'),
  require('./ipc/config'),
  require('./ipc/permissions'),
  require('./ipc/claude-settings'),
]) {
  area.register(context);
}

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
  initMenu({ sendToWindow: send, sidebarMode: booted.sidebarMode || 'recent', archivedShown: Boolean(booted.showArchived) });
  createWindow();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
});

app.on('window-all-closed', () => {
  disposeAll();
  if (process.platform !== 'darwin') app.quit();
});

/** Set once the person has agreed to stop working chats, so Quit then Close asks only once. */
let stopConfirmed = false;

/**
 * Quitting or closing the window stops every chat; ask first when some are
 * still working. Returns true when it is fine to go ahead.
 */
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
  disposeAll();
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
