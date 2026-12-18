/**
 * Keyboard shortcuts: every command that can have one, its default, and the
 * person's own choices on top. Main builds the menu's accelerators from it
 * and the window shows the same keys in its hints, so the two never disagree.
 *
 * Shortcuts are Electron accelerator strings. CmdOrCtrl is stored for the
 * main modifier, so a prefs file means the same keys on a Mac (⌘) and
 * elsewhere (Ctrl). Overrides hold only what differs from the default; an
 * empty string means "no shortcut".
 *
 * Plain functions with no DOM, so Node tests and main load it directly.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Shortcuts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * In menu order. `group` is the heading in the settings sheet. `dialog`
   * marks a command that opens a sheet or dialog: the menu adds "…" to it.
   * Menu items and tooltips take their wording from `label`.
   */
  const COMMANDS = [
    { id: 'new-chat', label: 'New chat', group: 'Chats', default: 'CmdOrCtrl+N' },
    { id: 'pick-folder', label: 'Open folder', dialog: true, group: 'Chats', default: 'CmdOrCtrl+O' },
    { id: 'interrupt', label: 'Stop reply', group: 'Chats', default: 'CmdOrCtrl+.' },
    { id: 'compact', label: 'Compact chat', group: 'Chats', default: '' },
    { id: 'focus-input', label: 'Go to message box', group: 'Chats', default: '' },
    { id: 'search-chats', label: 'Search chats', group: 'Chats', default: 'CmdOrCtrl+K' },
    { id: 'toggle-sidebar', label: 'Show or hide the sidebar', group: 'View', default: 'CmdOrCtrl+B' },
    { id: 'toggle-panel', label: 'Show or hide the info panel', group: 'View', default: 'CmdOrCtrl+I' },
    { id: 'toggle-theme', label: 'Switch dark and light', group: 'View', default: 'CmdOrCtrl+Shift+L' },
    { id: 'follow-system-theme', label: 'Follow system appearance', group: 'View', default: '' },
    { id: 'mode-recent', label: 'Sidebar: Recent', group: 'Sidebar', default: 'CmdOrCtrl+1' },
    { id: 'mode-project', label: 'Sidebar: Folders', group: 'Sidebar', default: 'CmdOrCtrl+2' },
    { id: 'mode-group', label: 'Sidebar: Groups', group: 'Sidebar', default: 'CmdOrCtrl+3' },
    { id: 'collapse-sidebar', label: 'Collapse all in sidebar', group: 'Sidebar', default: 'Alt+CmdOrCtrl+Left' },
    { id: 'expand-groups', label: 'Expand all groups', group: 'Sidebar', default: 'Alt+CmdOrCtrl+Right' },
    { id: 'show-archived', label: 'Show archived chats', group: 'Sidebar', default: 'CmdOrCtrl+Shift+A' },
    { id: 'collapse-steps', label: 'Collapse all steps', group: 'Transcript', default: 'Alt+CmdOrCtrl+[' },
    { id: 'expand-steps', label: 'Expand all steps', group: 'Transcript', default: 'Alt+CmdOrCtrl+]' },
    { id: 'review-stale', label: 'Tidy up idle chats', dialog: true, group: 'Tidy up', default: '' },
    { id: 'compress-archived', label: 'Compress archived chats', dialog: true, group: 'Tidy up', default: '' },
    { id: 'worktrees', label: 'Clean up worktrees', dialog: true, group: 'Tidy up', default: '' },
    { id: 'providers', label: 'Providers', dialog: true, group: 'App', default: 'CmdOrCtrl+,' },
    { id: 'sync-setup', label: 'Sync setup to all providers', group: 'App', default: '' },
    { id: 'manage-config', label: 'Connectors and plugins', dialog: true, group: 'App', default: '' },
    { id: 'permissions', label: 'Permissions', dialog: true, group: 'App', default: '' },
    { id: 'claude-settings', label: 'Claude Code settings', dialog: true, group: 'App', default: '' },
    { id: 'shortcuts', label: 'Keyboard shortcuts', dialog: true, group: 'App', default: 'CmdOrCtrl+/' },
  ];
  const BY_ID = new Map(COMMANDS.map((c) => [c.id, c]));

  /** Keys the standard menu items keep (copy, quit, zoom…), per platform. */
  const RESERVED = {
    both: {
      'CmdOrCtrl+Z': 'Undo', 'CmdOrCtrl+X': 'Cut', 'CmdOrCtrl+C': 'Copy', 'CmdOrCtrl+V': 'Paste',
      'CmdOrCtrl+A': 'Select All', 'CmdOrCtrl+W': 'Close Window', 'CmdOrCtrl+M': 'Minimize',
      'CmdOrCtrl+R': 'Reload', 'CmdOrCtrl+0': 'Actual Size', 'CmdOrCtrl+Plus': 'Zoom In',
      'CmdOrCtrl+=': 'Zoom In', 'CmdOrCtrl+-': 'Zoom Out',
    },
    mac: {
      'CmdOrCtrl+Shift+Z': 'Redo', 'CmdOrCtrl+Q': 'Quit', 'CmdOrCtrl+H': 'Hide',
      'Alt+CmdOrCtrl+H': 'Hide Others', 'Alt+CmdOrCtrl+I': 'Developer Tools', 'Ctrl+CmdOrCtrl+F': 'Full Screen',
    },
    other: { 'CmdOrCtrl+Y': 'Redo', 'CmdOrCtrl+Shift+I': 'Developer Tools', F11: 'Full Screen', 'Alt+F4': 'Quit' },
  };

  const MOD_ALIASES = {
    cmdorctrl: 'CmdOrCtrl', commandorcontrol: 'CmdOrCtrl',
    cmd: 'Cmd', command: 'Cmd', super: 'Cmd', meta: 'Cmd',
    ctrl: 'Ctrl', control: 'Ctrl',
    alt: 'Alt', option: 'Alt', altgr: 'Alt',
    shift: 'Shift',
  };
  const MOD_ORDER = ['CmdOrCtrl', 'Cmd', 'Ctrl', 'Alt', 'Shift'];
  const NAMED_KEYS = new Set([
    'Left', 'Right', 'Up', 'Down', 'Enter', 'Return', 'Backspace', 'Delete', 'Escape', 'Esc', 'Tab', 'Space',
    'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Plus',
  ]);
  const FKEY = /^F([1-9]|1[0-9]|2[0-4])$/;

  /**
   * One accelerator in a fixed spelling (modifiers in order, key last), or
   * null when it is not one. Spelling differences ("Command+Option+K") then
   * compare equal.
   */
  function normalize(accel) {
    if (typeof accel !== 'string' || !accel.trim() || accel.length > 40) return null;
    // "+" as the key is written "Plus"; a trailing "++" means the same.
    const parts = accel.trim().replace(/\+\+$/, '+Plus').split('+').map((p) => p.trim());
    const key = parts.pop();
    const mods = new Set();
    for (const p of parts) {
      const m = MOD_ALIASES[p.toLowerCase()];
      if (!m || mods.has(m)) return null;
      mods.add(m);
    }
    let k = key;
    if (/^[a-z]$/i.test(k)) k = k.toUpperCase();
    else if (/^[0-9]$/.test(k)) { /* digit */ } else if (FKEY.test(k.toUpperCase())) k = k.toUpperCase();
    else if (/^[[\]\\;',./`=-]$/.test(k)) { /* punctuation */ } else {
      const named = [...NAMED_KEYS].find((n) => n.toLowerCase() === k.toLowerCase());
      if (!named) return null;
      k = named === 'Return' ? 'Enter' : named === 'Esc' ? 'Escape' : named;
    }
    return [...MOD_ORDER.filter((m) => mods.has(m)), k].join('+');
  }

  /**
   * The same accelerator as the platform reads it: CmdOrCtrl becomes Cmd on
   * a Mac and Ctrl elsewhere. Used to compare two shortcuts for a clash.
   */
  function canonical(accel, mac) {
    const n = normalize(accel);
    if (!n) return null;
    const parts = n.split('+');
    const key = parts.pop();
    const mods = new Set(parts.map((m) => (m === 'CmdOrCtrl' ? (mac ? 'Cmd' : 'Ctrl') : m)));
    return [...MOD_ORDER.filter((m) => mods.has(m)), key].join('+');
  }

  /** Something that only types text, or nothing, cannot be a shortcut. */
  function usable(accel) {
    const n = normalize(accel);
    if (!n) return false;
    const parts = n.split('+');
    const key = parts.pop();
    if (FKEY.test(key)) return true;
    return parts.some((m) => m !== 'Shift');
  }

  /** The name of the standard menu item that owns these keys, or null. */
  function reservedBy(accel, mac) {
    const c = canonical(accel, mac);
    if (!c) return null;
    const lists = [RESERVED.both, mac ? RESERVED.mac : RESERVED.other];
    for (const list of lists) {
      for (const [keys, name] of Object.entries(list)) if (canonical(keys, mac) === c) return name;
    }
    return null;
  }

  /** KeyboardEvent.code to an accelerator key. Codes ignore layout and Option's special characters. */
  function keyOfCode(code) {
    if (!code) return null;
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1];
    m = /^(?:Digit|Numpad)([0-9])$/.exec(code);
    if (m) return m[1];
    if (FKEY.test(code)) return code;
    const map = {
      ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
      Enter: 'Enter', NumpadEnter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Escape: 'Escape',
      Tab: 'Tab', Space: 'Space', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert',
      BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',',
      Period: '.', Slash: '/', Backquote: '`', Minus: '-', Equal: '=', NumpadAdd: 'Plus', NumpadSubtract: '-',
    };
    return map[code] || null;
  }

  /**
   * The accelerator a key press makes, with the main modifier stored as
   * CmdOrCtrl. Null while only modifiers are down. A Windows key press is
   * refused: the system keeps those.
   */
  function fromEvent(e, mac) {
    const key = keyOfCode(e.code);
    if (!key) return null;
    if (!mac && e.metaKey) return null;
    const mods = [];
    if (mac ? e.metaKey : e.ctrlKey) mods.push('CmdOrCtrl');
    if (mac && e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    return normalize([...mods, key].join('+'));
  }

  const MAC_KEYS = {
    Left: '←', Right: '→', Up: '↑', Down: '↓', Enter: '↩', Backspace: '⌫', Delete: '⌦', Escape: '⎋',
    Tab: '⇥', Space: 'Space', PageUp: '⇞', PageDown: '⇟', Home: '↖', End: '↘', Plus: '+',
  };

  /** How a shortcut reads: ⌥⌘[ on a Mac, Ctrl+Alt+[ elsewhere. '' for none. */
  function display(accel, mac) {
    const n = normalize(accel);
    if (!n) return '';
    const parts = n.split('+');
    const key = parts.pop();
    const mods = new Set(parts.map((m) => (m === 'CmdOrCtrl' ? (mac ? 'Cmd' : 'Ctrl') : m)));
    if (mac) {
      const sym = [['Ctrl', '⌃'], ['Alt', '⌥'], ['Shift', '⇧'], ['Cmd', '⌘']].filter(([m]) => mods.has(m)).map(([, s]) => s).join('');
      return sym + (MAC_KEYS[key] || key);
    }
    const names = [['Ctrl', 'Ctrl'], ['Alt', 'Alt'], ['Shift', 'Shift'], ['Cmd', 'Win']].filter(([m]) => mods.has(m)).map(([, s]) => s);
    return [...names, key === 'Plus' ? '+' : key].join('+');
  }

  /**
   * Overrides read from prefs, kept only where they are a known command and
   * either '' (none) or a usable shortcut different from the default.
   */
  function sanitizeOverrides(overrides) {
    const out = {};
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return out;
    for (const [id, value] of Object.entries(overrides)) {
      const cmd = BY_ID.get(id);
      if (!cmd || typeof value !== 'string') continue;
      if (value === '') {
        if (cmd.default) out[id] = '';
        continue;
      }
      const n = usable(value) ? normalize(value) : null;
      if (n && n !== normalize(cmd.default)) out[id] = n;
    }
    return out;
  }

  /**
   * Every command's shortcut in effect: { id: accelerator | null }. A chosen
   * shortcut wins over a default that would clash with it, and no two
   * commands, nor a standard menu item, ever share keys.
   */
  function effective(overrides, mac) {
    const clean = sanitizeOverrides(overrides);
    const out = {};
    const taken = new Set();
    const claim = (id, accel) => {
      const c = canonical(accel, mac);
      if (!c || taken.has(c) || reservedBy(accel, mac)) return (out[id] = null);
      taken.add(c);
      out[id] = normalize(accel);
    };
    for (const cmd of COMMANDS) if (cmd.id in clean && clean[cmd.id]) claim(cmd.id, clean[cmd.id]);
    for (const cmd of COMMANDS) {
      if (cmd.id in out) continue;
      if (cmd.id in clean) out[cmd.id] = null;
      else claim(cmd.id, cmd.default);
    }
    return out;
  }

  /**
   * New overrides after giving `id` the shortcut `accel` ('' clears it).
   * Another command holding the same keys loses them; its id is returned as
   * `took`, so the sheet can say so.
   */
  function assign(overrides, id, accel, mac) {
    const cmd = BY_ID.get(id);
    if (!cmd) return { overrides: sanitizeOverrides(overrides), took: null };
    const next = { ...sanitizeOverrides(overrides) };
    let took = null;
    if (accel) {
      const now = effective(next, mac);
      const c = canonical(accel, mac);
      for (const other of COMMANDS) {
        if (other.id !== id && now[other.id] && canonical(now[other.id], mac) === c) {
          took = other.id;
          next[other.id] = '';
        }
      }
    }
    next[id] = accel ? normalize(accel) : '';
    return { overrides: sanitizeOverrides(next), took };
  }

  /** Overrides with one command back on its default. */
  function reset(overrides, id) {
    const next = { ...sanitizeOverrides(overrides) };
    delete next[id];
    return next;
  }

  /** The menu's wording for a command: its label, plus "…" when it opens a dialog; no "Sidebar: " prefix. */
  function menuLabel(id) {
    const c = BY_ID.get(id);
    return c ? c.label.replace(/^Sidebar: /, '') + (c.dialog ? '…' : '') : id;
  }

  return { COMMANDS, menuLabel, normalize, canonical, usable, reservedBy, fromEvent, display, sanitizeOverrides, effective, assign, reset };
});
