'use strict';
/* Keyboard shortcuts: the sheet that assigns them, and the hints that show them. */

/* ------------------------------ hints ------------------------------ */

/**
 * Buttons and labels that mention a shortcut read it from the registry, so
 * a changed or removed shortcut never leaves a stale hint behind.
 * `data-shortcut` holds the keys as text; `data-shortcut-title` adds them
 * to the tooltip after its plain wording.
 */
function renderShortcutHints() {
  for (const el of document.querySelectorAll('[data-shortcut]')) {
    const keys = shortcutLabel(el.dataset.shortcut);
    el.textContent = keys;
    el.hidden = !keys;
  }
  for (const el of document.querySelectorAll('[data-shortcut-title]')) {
    if (el.dataset.baseTitle === undefined) el.dataset.baseTitle = el.title;
    const keys = shortcutLabel(el.dataset.shortcutTitle);
    el.title = `${el.dataset.baseTitle}${keys ? ` (${keys})` : ''}${keyLabel(el.dataset.titleAfter || '')}`;
  }
}

/** After a change: the hints, plus the texts built in code that name keys. */
function refreshShortcutTexts() {
  renderShortcutHints();
  setBusy(state.busy);
  if (state.theme) applyTheme(state.theme);
  renderProfileSwitch();
}

/* ------------------------------ sheet ------------------------------ */

let shortcutsView = null;

async function saveShortcuts(overrides) {
  state.shortcuts = overrides;
  await bridge.setPrefs({ shortcuts: overrides });
  refreshShortcutTexts();
}

/** One row: label, a note, the keys button (click to record) and the reset button. */
function shortcutRow(cmd, accel, noteText, { record, reset: onReset }) {
  const row = node('div', 'shortcut-row');
  row.dataset.id = cmd.id;
  const label = node('span', 'shortcut-label');
  label.textContent = cmd.label;
  const note = node('span', 'shortcut-note muted small');
  note.textContent = noteText;
  const keys = node('button', 'shortcut-keys');
  keys.textContent = Shortcuts.display(accel, IS_MAC) || 'None';
  keys.classList.toggle('none', !accel);
  keys.title = 'Click, then press the new keys';
  keys.addEventListener('click', () => {
    record(keys, note);
    keys.classList.add('recording');
    keys.textContent = 'Press keys…';
    note.textContent = '';
    bridge.setShortcutRecording({ on: true });
  });
  const reset = node('button', 'btn btn-ghost btn-sm shortcut-reset');
  reset.appendChild(icon('reset'));
  reset.title = `Back to the default (${Shortcuts.display(cmd.default, IS_MAC) || 'none'})`;
  reset.setAttribute('aria-label', `Reset ${cmd.label}`);
  reset.hidden = !(cmd.id in state.shortcuts);
  reset.addEventListener('click', onReset);
  row.append(label, note, keys, reset);
  return row;
}

/** Notes for the two rows involved when a new shortcut took keys from another command. */
function takenNotes(id, took) {
  if (!took) return {};
  const label = (cmdId) => Shortcuts.COMMANDS.find((c) => c.id === cmdId).label;
  return {
    [id]: `Moved from “${label(took)}”.`,
    [took]: `Its keys went to “${label(id)}”.`,
  };
}

/** The line under the sheet title. */
function shortcutsHelpText() {
  return `Click a shortcut, then press the keys you want. Esc cancels, ${IS_MAC ? '⌫' : 'Backspace'} removes it. `
    + `Use ${IS_MAC ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'} so typing is never caught, or a function key.`;
}

/** Why a recorded key can't be used (too plain, or kept by the app), or '' when it can. */
function shortcutRejection(accel) {
  if (!Shortcuts.usable(accel)) return `Add ${IS_MAC ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'}: on its own that key types.`;
  const owner = Shortcuts.reservedBy(accel, IS_MAC);
  return owner ? `${Shortcuts.display(accel, IS_MAC)} is kept for ${owner}.` : '';
}

/** A group heading in the shortcut list. */
function shortcutGroupTitle(group) {
  const title = node('div', 'shortcut-group');
  title.textContent = group;
  return title;
}

/** The footer with the "Reset all" button; `onReset` runs on a click. */
function shortcutResetFoot(onReset) {
  const foot = node('div', 'shortcut-foot');
  const resetAll = node('button', 'btn btn-sm');
  resetAll.textContent = 'Reset all to defaults';
  resetAll.addEventListener('click', onReset);
  foot.appendChild(resetAll);
  return foot;
}

/** Rebuild the grouped command list; `hooksFor(cmd)` gives each row its `record` and `reset` handlers. */
function fillShortcutList(list, notes, hooksFor) {
  list.innerHTML = '';
  const now = Shortcuts.effective(state.shortcuts, IS_MAC);
  let group = null;
  for (const cmd of Shortcuts.COMMANDS) {
    if (cmd.group !== group) {
      group = cmd.group;
      list.appendChild(shortcutGroupTitle(group));
    }
    list.appendChild(shortcutRow(cmd, now[cmd.id], notes[cmd.id] || '', hooksFor(cmd)));
  }
}

/**
 * Every command with its keys. Click the keys and press new ones; the menu
 * stands down meanwhile, so the press is recorded rather than run.
 */
function openShortcuts() {
  if (shortcutsView) return;
  let recording = null; // { id, button, note }

  const stopRecording = () => {
    if (!recording) return;
    recording.button.classList.remove('recording');
    recording = null;
    bridge.setShortcutRecording({ on: false });
  };
  const { backdrop, sheet, sub } = openSheet({
    title: 'Keyboard shortcuts',
    className: 'shortcuts-sheet',
    onClose: () => {
      stopRecording();
      document.removeEventListener('keydown', onKey, true);
      shortcutsView = null;
    },
  });
  shortcutsView = backdrop;
  sub.textContent = shortcutsHelpText();
  const list = node('div', 'shortcut-list');
  sheet.append(list, shortcutResetFoot(async () => {
    stopRecording();
    await saveShortcuts({});
    draw();
  }));

  const draw = (notes = {}) => fillShortcutList(list, notes, (cmd) => ({
    record: (keys, note) => {
      stopRecording();
      recording = { id: cmd.id, button: keys, note };
    },
    reset: async () => {
      stopRecording();
      await saveShortcuts(Shortcuts.reset(state.shortcuts, cmd.id));
      draw();
    },
  }));

  // Capture phase: while recording, the press belongs to the sheet, not to the
  // window's own key handlers. Otherwise Escape reaches the sheet's own close.
  async function onKey(e) {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    const { id, note } = recording;
    if (plain && e.key === 'Escape') {
      stopRecording();
      return draw();
    }
    if (plain && (e.key === 'Backspace' || e.key === 'Delete')) {
      stopRecording();
      await saveShortcuts(Shortcuts.assign(state.shortcuts, id, '', IS_MAC).overrides);
      return draw();
    }
    const accel = Shortcuts.fromEvent(e, IS_MAC);
    if (!accel) return; // only modifiers so far
    const rejection = shortcutRejection(accel);
    if (rejection) {
      note.textContent = rejection;
      return;
    }
    stopRecording();
    const { overrides, took } = Shortcuts.assign(state.shortcuts, id, accel, IS_MAC);
    await saveShortcuts(overrides);
    draw(takenNotes(id, took));
  }

  document.addEventListener('keydown', onKey, true);
  draw();
  sheet.querySelector('.shortcut-keys')?.focus();
}
