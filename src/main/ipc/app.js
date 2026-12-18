'use strict';
/**
 * IPC for the app as a whole: start-up state, prefs, the menu's recording
 * mode, the waiting badge, focusing the window and keeping the computer awake.
 */

const fs = require('node:fs');
const os = require('node:os');
const { app, powerSaveBlocker } = require('electron');
const { profileHealth } = require('../profiles');
const platform = require('../platform');
const { loadPrefs, savePrefs, rendererPrefs, rendererPatchProblem } = require('../prefs');
const menu = require('../menu');
const Shortcuts = require('../../renderer/shortcuts');
const { handle } = require('./common');

/** Checked once: finding Git Bash can run `where git`. */
let setupChecked;
const setupProblem = () => (setupChecked === undefined ? (setupChecked = platform.setupProblem()) : setupChecked);

/** Keeps the machine from sleeping while a long run is in flight. */
let keepAwakeId = null;

function register({ window }) {
  handle('app:bootstrap', () => {
    // A reload while the shortcuts sheet was recording must not leave the menu off.
    menu.setMenuState({ recording: false });
    // A reload starts with no waiting chats; the old count would linger.
    platform.setWaitingBadge(window(), 0, { app });
    const prefs = loadPrefs();
    return {
      ok: true,
      profiles: profileHealth(),
      ...rendererPrefs(prefs),
      home: os.homedir(),
      platform: process.platform,
      setupProblem: setupProblem(),
      lastCwd: prefs.lastCwd && fs.existsSync(prefs.lastCwd) ? prefs.lastCwd : os.homedir(),
    };
  });

  handle('prefs:set', (patch) => {
    const problem = rendererPatchProblem(patch);
    if (problem) return { ok: false, error: problem };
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
    platform.setWaitingBadge(window(), Number(text) || 0, { app });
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
