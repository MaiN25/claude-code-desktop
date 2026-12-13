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

/**
 * Every command with its keys. Click the keys and press new ones; the menu
 * stands down meanwhile, so the press is recorded rather than run.
 */
function openShortcuts() {
  if (shortcutsView) return;
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet shortcuts-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', 'Keyboard shortcuts');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  shortcutsView = backdrop;

  let recording = null; // { id, button, note }

  const stopRecording = () => {
    if (!recording) return;
    recording.button.classList.remove('recording');
    recording = null;
    bridge.setShortcutRecording({ on: false });
  };
  const close = () => {
    stopRecording();
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    shortcutsView = null;
  };

  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Keyboard shortcuts';
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.title = 'Close';
  x.setAttribute('aria-label', 'Close');
  x.addEventListener('click', close);
  head.append(h, x);
  const sub = node('p', 'muted small');
  sub.textContent = `Click a shortcut, then press the keys you want. Esc cancels, ${IS_MAC ? '⌫' : 'Backspace'} removes it. `
    + `Use ${IS_MAC ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'} so typing is never caught, or a function key.`;
  const list = node('div', 'shortcut-list');
  const foot = node('div', 'shortcut-foot');
  const resetAll = node('button', 'btn btn-sm');
  resetAll.textContent = 'Reset all to defaults';
  resetAll.addEventListener('click', async () => {
    stopRecording();
    await saveShortcuts({});
    draw();
  });
  foot.appendChild(resetAll);
  sheet.append(head, sub, list, foot);

  const draw = (notes = {}) => {
    list.innerHTML = '';
    const now = Shortcuts.effective(state.shortcuts, IS_MAC);
    let group = null;
    for (const cmd of Shortcuts.COMMANDS) {
      if (cmd.group !== group) {
        group = cmd.group;
        const title = node('div', 'shortcut-group');
        title.textContent = group;
        list.appendChild(title);
      }
      const row = node('div', 'shortcut-row');
      row.dataset.id = cmd.id;
      const label = node('span', 'shortcut-label');
      label.textContent = cmd.label;
      const note = node('span', 'shortcut-note muted small');
      note.textContent = notes[cmd.id] || '';
      const keys = node('button', 'shortcut-keys');
      keys.textContent = Shortcuts.display(now[cmd.id], IS_MAC) || 'None';
      keys.classList.toggle('none', !now[cmd.id]);
      keys.title = 'Click, then press the new keys';
      keys.addEventListener('click', () => {
        stopRecording();
        recording = { id: cmd.id, button: keys, note };
        keys.classList.add('recording');
        keys.textContent = 'Press keys…';
        note.textContent = '';
        bridge.setShortcutRecording({ on: true });
      });
      const reset = node('button', 'btn btn-ghost btn-sm shortcut-reset');
      reset.textContent = '↺';
      reset.title = `Back to the default (${Shortcuts.display(cmd.default, IS_MAC) || 'none'})`;
      reset.setAttribute('aria-label', `Reset ${cmd.label}`);
      reset.hidden = !(cmd.id in state.shortcuts);
      reset.addEventListener('click', async () => {
        stopRecording();
        await saveShortcuts(Shortcuts.reset(state.shortcuts, cmd.id));
        draw();
      });
      row.append(label, note, keys, reset);
      list.appendChild(row);
    }
  };

  // Capture phase: the press belongs to the sheet, not to the window's own key handlers.
  async function onKey(e) {
    if (!recording) {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
      return;
    }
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
    if (!Shortcuts.usable(accel)) {
      note.textContent = `Add ${IS_MAC ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'}: on its own that key types.`;
      return;
    }
    const owner = Shortcuts.reservedBy(accel, IS_MAC);
    if (owner) {
      note.textContent = `${Shortcuts.display(accel, IS_MAC)} is kept for ${owner}.`;
      return;
    }
    stopRecording();
    const { overrides, took } = Shortcuts.assign(state.shortcuts, id, accel, IS_MAC);
    await saveShortcuts(overrides);
    const notes = {};
    if (took) {
      const from = Shortcuts.COMMANDS.find((c) => c.id === took);
      notes[id] = `Moved from “${from.label}”.`;
      notes[took] = `Its keys went to “${Shortcuts.COMMANDS.find((c) => c.id === id).label}”.`;
    }
    draw(notes);
  }

  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  draw();
  sheet.querySelector('.shortcut-keys')?.focus();
}
