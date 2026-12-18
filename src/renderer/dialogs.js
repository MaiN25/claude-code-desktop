'use strict';
/* Dialogs and the floating menu. */

/* --------------------------- dialog and menu --------------------------- */

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
const focusablesIn = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((el) => !el.hidden && !el.closest('[hidden]'));

/** Keep Tab inside `root`: wrap from the last control to the first and back. */
function trapTab(root, e) {
  if (e.key !== 'Tab') return;
  const list = focusablesIn(root);
  if (!list.length) return e.preventDefault();
  const first = list[0];
  const last = list[list.length - 1];
  const at = document.activeElement;
  if (!root.contains(at)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && at === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && at === last) {
    e.preventDefault();
    first.focus();
  }
}

/** Give focus back to where it was before a dialog opened, if that is still on the page. */
function restoreFocus(el) {
  if (el?.isConnected && typeof el.focus === 'function') el.focus();
}

/**
 * Electron has no `window.prompt`, so naming and confirming go through this.
 * Resolves to the entered string, `true` for a bare confirm, or null on cancel.
 */
function openDialog({ title, body = '', value = null, okLabel = 'Save', danger = false, items = null, extraLabel = null }) {
  const wantsInput = value !== null;
  const opener = document.activeElement;
  fillDialog({ title, body, value, okLabel, danger, items, extraLabel });
  dom.dialog.hidden = false;
  if (wantsInput) {
    dom.dialogInput.focus();
    dom.dialogInput.select();
  } else {
    dom.dialogOk.focus();
  }

  const boxes = () => [...dom.dialogList.querySelectorAll('input')];
  const syncCount = () => {
    if (!items) return;
    const all = boxes();
    const on = all.filter((b) => b.checked).length;
    dom.dialogSelected.textContent = `${on} of ${all.length} selected`;
    dom.dialogToggleAll.textContent = on === all.length ? 'Select none' : 'Select all';
    dom.dialogOk.disabled = on === 0 && !extraLabel;
  };
  syncCount();

  return new Promise((resolve) => {
    const onToggleAll = () => {
      const all = boxes();
      const target = all.some((b) => !b.checked);
      for (const b of all) b.checked = target;
      syncCount();
    };
    const close = (result) => {
      dom.dialog.hidden = true;
      dom.dialogOk.disabled = false;
      dom.dialogList.removeEventListener('change', syncCount);
      dom.dialogToggleAll.removeEventListener('click', onToggleAll);
      dom.dialogForm.removeEventListener('submit', onSubmit);
      dom.dialogExtra.removeEventListener('click', onExtra);
      dom.dialogCancel.removeEventListener('click', onCancel);
      dom.dialog.removeEventListener('mousedown', onBackdrop);
      document.removeEventListener('keydown', onKey, true);
      restoreFocus(opener);
      resolve(result);
    };
    const checked = () => [...dom.dialogList.querySelectorAll('input:checked')].map((b) => b.value);
    const onSubmit = (e) => {
      e.preventDefault();
      if (items) return close({ action: 'ok', keys: checked() });
      if (!wantsInput) return close(true);
      const text = dom.dialogInput.value.trim();
      if (text) close(text);
    };
    const onExtra = () => close({ action: 'extra', keys: checked() });
    const onCancel = () => close(null);
    const onBackdrop = (e) => {
      if (e.target === dom.dialog) close(null);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(null);
      } else trapTab(dom.dialogForm, e);
    };
    dom.dialogList.addEventListener('change', syncCount);
    dom.dialogToggleAll.addEventListener('click', onToggleAll);
    dom.dialogForm.addEventListener('submit', onSubmit);
    dom.dialogExtra.addEventListener('click', onExtra);
    dom.dialogCancel.addEventListener('click', onCancel);
    dom.dialog.addEventListener('mousedown', onBackdrop);
    document.addEventListener('keydown', onKey, true);
  });
}

/** Set the dialog's texts, input, checklist and buttons (it is shown by the caller). */
function fillDialog({ title, body, value, okLabel, danger, items, extraLabel }) {
  const wantsInput = value !== null;
  dom.dialogTitle.textContent = title;
  dom.dialogBody.textContent = body;
  dom.dialogBody.hidden = !body;
  dom.dialogInput.hidden = !wantsInput;
  dom.dialogInput.value = wantsInput ? value : '';
  dom.dialogListWrap.hidden = !items;
  dom.dialogList.innerHTML = '';
  for (const item of items || []) dom.dialogList.appendChild(dialogItemRow(item));
  dom.dialogExtra.hidden = !extraLabel;
  dom.dialogExtra.textContent = extraLabel || '';
  dom.dialogOk.textContent = okLabel;
  dom.dialogOk.classList.toggle('btn-danger', danger);
  dom.dialogOk.classList.toggle('btn-accent', !danger);
}

function dialogItemRow(item) {
  const row = node('label', 'dialog-item');
  const box = node('input');
  box.type = 'checkbox';
  box.checked = item.checked !== false;
  box.value = item.key;
  const text = node('span', 'dialog-item-text');
  const label = node('span', 'dialog-item-label');
  label.textContent = item.label;
  text.appendChild(label);
  if (item.sub) {
    const sub = node('span', 'dialog-item-sub');
    sub.textContent = item.sub;
    text.appendChild(sub);
  }
  row.append(box, text);
  return row;
}

const askName = (title, value, okLabel = 'Save') => openDialog({ title, value, okLabel });
// Red only when the button destroys something; a restorable action keeps the accent.
const DESTRUCTIVE_LABEL = /^(delete|remove|stop|discard|uninstall)/i;
const askConfirm = (title, body, okLabel = 'Delete') =>
  openDialog({ title, body, okLabel, danger: DESTRUCTIVE_LABEL.test(okLabel) });

let menuOpener = null;

/** Arrow keys move through the open menu; Tab and Escape close it and return to the opener. */
function onMenuKey(e) {
  const items = [...dom.menu.querySelectorAll('.menu-item')];
  const at = items.indexOf(document.activeElement);
  const go = (i) => {
    e.preventDefault();
    items[(i + items.length) % items.length]?.focus();
  };
  if (e.key === 'ArrowDown') go(at + 1);
  else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(-1);
  else if (e.key === 'Escape') {
    e.preventDefault();
    closeMenu();
  } else if (e.key === 'Tab') closeMenu(); // focus returns to the opener, then Tab moves on from it
}

/** Pop a menu next to `anchor`. Items: {label, action, danger} | {heading} | 'sep'. */
function openMenu(anchor, items) {
  closeMenu();
  menuOpener = anchor;
  if (!dom.menu.dataset.keys) {
    dom.menu.dataset.keys = '1';
    dom.menu.addEventListener('keydown', onMenuKey);
  }
  dom.menu.innerHTML = '';
  for (const item of items) {
    if (item === 'sep') {
      dom.menu.appendChild(node('div', 'menu-sep'));
      continue;
    }
    if (item.heading) {
      const head = node('div', 'menu-heading');
      head.textContent = item.heading;
      dom.menu.appendChild(head);
      continue;
    }
    const button = node('button', `menu-item${item.danger ? ' danger' : ''}`);
    button.setAttribute('role', 'menuitem');
    button.textContent = item.label;
    if (item.hint) {
      const hint = node('span', 'menu-hint');
      hint.textContent = item.hint;
      button.appendChild(hint);
    }
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMenu();
      item.action();
    });
    dom.menu.appendChild(button);
  }

  dom.menu.hidden = false;
  dom.menu.querySelector('.menu-item')?.focus({ preventScroll: true });
  // Measure, then keep the menu inside the window.
  const box = anchor.getBoundingClientRect();
  const menu = dom.menu.getBoundingClientRect();
  const left = Math.min(box.left, window.innerWidth - menu.width - 8);
  const below = box.bottom + 4;
  const top = below + menu.height > window.innerHeight ? Math.max(8, box.top - menu.height - 4) : below;
  dom.menu.style.left = `${Math.max(8, left)}px`;
  dom.menu.style.top = `${top}px`;
}

function closeMenu() {
  const hadFocus = dom.menu.contains(document.activeElement);
  const opener = menuOpener;
  dom.menu.hidden = true;
  menuOpener = null;
  if (hadFocus) restoreFocus(opener);
}

/**
 * A sheet over the window: a titled head with a close button, and a muted
 * line under it for the caller to fill. The backdrop, the close button and Escape close
 * it, then `onClose` runs. Returns the parts, and the close to use everywhere.
 */
function openSheet({ title, className = '', onClose = null }) {
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', `providers-sheet${className ? ` ${className}` : ''}`);
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', title);
  sheet.tabIndex = -1;
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const opener = document.activeElement;

  // Escape is heard on the document, wherever focus is: listening on the
  // backdrop missed it while focus stayed in the composer. Only the topmost
  // sheet closes, and not while a floating menu over it takes the key.
  const onKey = (e) => {
    // A sheet removed some other way takes its listener with it here.
    if (!backdrop.isConnected) return document.removeEventListener('keydown', onKey);
    if (e.defaultPrevented || !dom.menu.hidden) return;
    if ([...document.querySelectorAll('.providers-backdrop')].pop() !== backdrop) return;
    if (e.key === 'Tab') return trapTab(sheet, e);
    if (e.key !== 'Escape') return;
    e.preventDefault();
    close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKey);
    stopWatching();
    backdrop.remove();
    restoreFocus(opener);
    onClose?.();
  };
  // Callers fill the sheet after this returns, and some fill it again after an
  // await, so focus the first control a tick later and keep looking while the
  // sheet changes. Stop for good once the person moves focus or acts inside it.
  const firstControl = () => focusablesIn(sheet).find((el) => !el.classList.contains('icon-btn'));
  let autoFocused = null;
  let watcher = null;
  const stopWatching = () => {
    watcher?.disconnect();
    watcher = null;
    clearTimeout(giveUp);
  };
  const autoFocus = () => {
    if (!backdrop.isConnected) return stopWatching();
    const at = document.activeElement;
    // Focus the person (or an earlier pass) put somewhere in the sheet stays.
    if (sheet.contains(at) && at !== sheet && at !== autoFocused) return stopWatching();
    const target = firstControl() || (autoFocused ? null : focusablesIn(sheet)[0] || sheet);
    if (!target || target === at) return;
    autoFocused = target;
    target.focus();
    if (firstControl() === target) stopWatching();
  };
  const giveUp = setTimeout(stopWatching, 3000);
  setTimeout(autoFocus, 0);
  watcher = new MutationObserver(autoFocus);
  watcher.observe(sheet, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'disabled'] });
  sheet.addEventListener('mousedown', stopWatching);
  sheet.addEventListener('keydown', stopWatching);
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());

  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = title;
  const x = node('button', 'icon-btn');
  x.appendChild(icon('close', { size: 14 }));
  x.title = 'Close';
  x.setAttribute('aria-label', 'Close');
  x.addEventListener('click', close);
  head.append(h, x);
  const sub = node('p', 'muted small');
  sheet.append(head, sub);
  return { backdrop, sheet, head, sub, close };
}
