'use strict';
/**
 * IPC for the app as a whole: start-up state, prefs, the menu's recording
 * mode, the dock badge, focusing the window and keeping the computer awake.
 */

const fs = require('node:fs');
const os = require('node:os');
const { app, powerSaveBlocker } = require('electron');
const { profileHealth } = require('../profiles');
const platform = require('../platform');
const { loadPrefs, savePrefs, costPrefs } = require('../prefs');
const menu = require('../menu');
const Shortcuts = require('../../renderer/shortcuts');
const { handle } = require('./common');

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

const objectOr = (value, fallback) => (value && typeof value === 'object' ? value : fallback);

/** Keeps the machine from sleeping while a long run is in flight. */
let keepAwakeId = null;

function register({ window }) {
  handle('app:bootstrap', () => {
    // A reload while the shortcuts sheet was recording must not leave the menu off.
    menu.setMenuState({ recording: false });
    const prefs = loadPrefs();
    return {
      ok: true,
      profiles: profileHealth(),
      model: prefs.model || null,
      // Medium unless chosen otherwise: most chat turns do not need deep thinking.
      effort: 'effort' in prefs ? prefs.effort : 'medium',
      ...costPrefs(prefs),
      chatModels: objectOr(prefs.chatModels, {}),
      chatTools: objectOr(prefs.chatTools, {}),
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
      showArchived: Boolean(prefs.showArchived),
      openRows: prefs.openRows || [],
      archived: prefs.archived || [],
      pinned: prefs.pinned || [],
      forks: objectOr(prefs.forks, {}),
      shortcuts: Shortcuts.sanitizeOverrides(prefs.shortcuts),
      mcpOff: objectOr(prefs.mcpOff, {}),
      spend: objectOr(prefs.spend, {}),
      desktopArchiveSeen: prefs.desktopArchiveSeen || [],
      desktopGroupsSeen: prefs.desktopGroupsSeen || [],
      archiveDecisions: prefs.archiveDecisions || {},
      sidebarWidth: prefs.sidebarWidth || null,
      panelWidth: prefs.panelWidth || null,
      theme: prefs.theme || 'system',
      keepAwake: Boolean(prefs.keepAwake),
    };
  });

  handle('prefs:set', (patch) => {
    const shortcutsChanged = 'shortcuts' in patch;
    if (shortcutsChanged) patch = { ...patch, shortcuts: Shortcuts.sanitizeOverrides(patch.shortcuts) };
    const prefs = savePrefs(patch);
    // The tick must follow the sidebar's own control, not only the menu's clicks,
    // or the two disagree about which grouping is showing.
    const rebuilt = menu.setMenuState({
      sidebarMode: patch.sidebarMode || undefined,
      archivedShown: typeof patch.showArchived === 'boolean' ? patch.showArchived : undefined,
    });
    if (shortcutsChanged && !rebuilt) menu.buildMenu();
    return { ok: true, prefs };
  });

  // The shortcuts sheet is listening for keys: the menu stands down so ⌘N records instead of opening a chat.
  handle('shortcuts:recording', ({ on }) => {
    menu.setMenuState({ recording: Boolean(on) });
    return { ok: true };
  });

  handle('app:badge', ({ text }) => {
    if (process.platform === 'darwin' && app.dock) app.dock.setBadge(String(text || ''));
    return { ok: true };
  });

  handle('app:focus', () => {
    const win = window();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    return { ok: true };
  });

  handle('power:keep-awake', ({ on }) => {
    if (on && keepAwakeId === null) {
      keepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
    } else if (!on && keepAwakeId !== null) {
      powerSaveBlocker.stop(keepAwakeId);
      keepAwakeId = null;
    }
    return { ok: true, on: keepAwakeId !== null };
  });
}

module.exports = { register };
