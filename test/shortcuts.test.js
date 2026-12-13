'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../src/renderer/shortcuts');

test('spellings normalize to one form', () => {
  assert.equal(S.normalize('Command+Option+k'), 'Cmd+Alt+K');
  assert.equal(S.normalize('shift+cmdorctrl+l'), 'CmdOrCtrl+Shift+L');
  assert.equal(S.normalize('CmdOrCtrl+Return'), 'CmdOrCtrl+Enter');
  assert.equal(S.normalize('CmdOrCtrl++'), 'CmdOrCtrl+Plus');
  assert.equal(S.normalize('Ctrl+Ctrl+K'), null);
  assert.equal(S.normalize('Hyper+K'), null);
  assert.equal(S.normalize(''), null);
});

test('CmdOrCtrl clashes with Cmd on a Mac and with Ctrl elsewhere', () => {
  assert.equal(S.canonical('CmdOrCtrl+K', true), S.canonical('Cmd+K', true));
  assert.equal(S.canonical('CmdOrCtrl+K', false), S.canonical('Ctrl+K', false));
  assert.notEqual(S.canonical('CmdOrCtrl+K', true), S.canonical('Ctrl+K', true));
});

test('a shortcut needs a modifier other than Shift, unless it is a function key', () => {
  assert.equal(S.usable('K'), false);
  assert.equal(S.usable('Shift+K'), false);
  assert.equal(S.usable('Alt+K'), true);
  assert.equal(S.usable('F5'), true);
});

test('standard menu keys are reserved per platform', () => {
  assert.equal(S.reservedBy('CmdOrCtrl+C', true), 'Copy');
  assert.equal(S.reservedBy('Cmd+Q', true), 'Quit');
  assert.equal(S.reservedBy('CmdOrCtrl+Q', false), null);
  assert.equal(S.reservedBy('Ctrl+Y', false), 'Redo');
  assert.equal(S.reservedBy('CmdOrCtrl+J', true), null);
});

test('a key press becomes an accelerator from its code, not the typed character', () => {
  // Option+[ types “ on a Mac; the code still says BracketLeft.
  assert.equal(S.fromEvent({ code: 'BracketLeft', key: '“', metaKey: true, altKey: true }, true), 'CmdOrCtrl+Alt+[');
  assert.equal(S.fromEvent({ code: 'KeyK', ctrlKey: true, shiftKey: true }, false), 'CmdOrCtrl+Shift+K');
  assert.equal(S.fromEvent({ code: 'KeyK', ctrlKey: true, metaKey: true }, true), 'CmdOrCtrl+Ctrl+K');
  assert.equal(S.fromEvent({ code: 'ShiftLeft', shiftKey: true }, true), null);
  assert.equal(S.fromEvent({ code: 'KeyK', metaKey: true }, false), null);
});

test('display reads the platform way', () => {
  assert.equal(S.display('Alt+CmdOrCtrl+[', true), '⌥⌘[');
  assert.equal(S.display('Alt+CmdOrCtrl+[', false), 'Ctrl+Alt+[');
  assert.equal(S.display('CmdOrCtrl+Shift+Left', true), '⇧⌘←');
  assert.equal(S.display('', true), '');
});

test('defaults apply, overrides win, and no two commands share keys', () => {
  const base = S.effective({}, true);
  assert.equal(base['new-chat'], 'CmdOrCtrl+N');
  assert.equal(base.compact, null);
  // Giving Compact the keys of New chat leaves New chat with none.
  const moved = S.effective({ compact: 'CmdOrCtrl+N' }, true);
  assert.equal(moved.compact, 'CmdOrCtrl+N');
  assert.equal(moved['new-chat'], null);
  const keys = Object.values(S.effective({ compact: 'Cmd+N', 'search-chats': 'CmdOrCtrl+B' }, true)).filter(Boolean).map((a) => S.canonical(a, true));
  assert.equal(new Set(keys).size, keys.length);
});

test('prefs are cleaned: unknown commands, junk, reserved-free defaults', () => {
  const clean = S.sanitizeOverrides({ nope: 'CmdOrCtrl+J', 'new-chat': 'CmdOrCtrl+N', compact: 'J', toggle_x: 3, interrupt: '', 'focus-input': 'alt+cmdorctrl+l' });
  assert.deepEqual(clean, { interrupt: '', 'focus-input': 'CmdOrCtrl+Alt+L' });
  assert.deepEqual(S.sanitizeOverrides(null), {});
  assert.deepEqual(S.sanitizeOverrides(['x']), {});
  // A reserved key saved by hand never reaches the menu.
  assert.equal(S.effective({ compact: 'CmdOrCtrl+C' }, true).compact, null);
});

test('assigning keys another command holds moves them, and reset brings a default back', () => {
  const { overrides, took } = S.assign({}, 'compact', 'CmdOrCtrl+B', true);
  assert.equal(took, 'toggle-sidebar');
  assert.deepEqual(overrides, { compact: 'CmdOrCtrl+B', 'toggle-sidebar': '' });
  const cleared = S.assign(overrides, 'compact', '', true).overrides;
  assert.deepEqual(cleared, { 'toggle-sidebar': '' });
  assert.deepEqual(S.reset(cleared, 'toggle-sidebar'), {});
  assert.equal(S.assign({}, 'nope', 'CmdOrCtrl+J', true).took, null);
});

test('every command reaches the window: the preload lets its menu message through', () => {
  const preload = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/main/preload.js'), 'utf8');
  const missing = S.COMMANDS.filter((c) => !preload.includes(`'menu:${c.id}'`)).map((c) => c.id);
  assert.deepEqual(missing, []);
});
