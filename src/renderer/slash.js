'use strict';
/*
 * The `/` popup above the composer, and output from local slash commands.
 *
 * Typing `/` at the start of a message lists the commands this chat can run:
 * Claude Code's own, its skills, and the ones the app answers itself
 * (`Commands.APP_COMMANDS`). Matching and ranking live in commands.js.
 *
 * The list is kept per provider, so a new chat with no process yet still
 * offers what that provider's last chat reported.
 */

/** Full command lists by provider id, from `getCommands` and `commands` events. */
state.commandsByProfile = state.commandsByProfile || {};
/** Command names by provider id from the last `init`, for before a full list arrives. */
state.slashNames = state.slashNames || {};

/** Rows the popup shows before it scrolls. */
const SLASH_VISIBLE_ROWS = 8;

const slash = { el: null, items: [], index: 0, dismissed: null };

function rememberCommands(profileId, commands) {
  if (!profileId || !Array.isArray(commands) || !commands.length) return;
  state.commandsByProfile[profileId] = commands;
  if (slash.el && !slash.el.hidden) updateSlashPopup();
}

function rememberSlashNames(profileId, names) {
  if (!Array.isArray(names) || !names.length) return;
  state.slashNames[profileId || ''] = names;
  state.slashNames.last = names;
}

/** Ask the attached chat for its commands. Called once a chat attaches. */
async function loadCommands() {
  const conversationId = state.conversationId;
  if (!conversationId) return;
  const profileId = currentProfileId();
  const r = await bridge.getCommands({ conversationId });
  if (r?.ok) rememberCommands(profileId, r.commands);
}

/** What the popup offers now: this provider's list, else its init names, else the last init's. */
function availableCommands() {
  const pid = currentProfileId();
  const list = state.commandsByProfile[pid] || state.slashNames[pid] || state.slashNames.last || [];
  return Commands.mergeCommands(list);
}

function slashPopup() {
  if (slash.el) return slash.el;
  const box = node('div', 'slash-popup');
  box.id = 'slash-popup';
  box.hidden = true;
  box.setAttribute('role', 'listbox');
  box.setAttribute('aria-label', 'Slash commands');
  // Keep the caret in the box: a click on a row must not blur the input first.
  box.addEventListener('mousedown', (e) => e.preventDefault());
  el('composer').appendChild(box);
  dom.input.setAttribute('aria-controls', box.id);
  dom.input.setAttribute('aria-autocomplete', 'list');
  slash.el = box;
  return box;
}

function hideSlashPopup() {
  if (!slash.el || slash.el.hidden) return;
  slash.el.hidden = true;
  slash.items = [];
  dom.input.setAttribute('aria-expanded', 'false');
}

/** Show, refresh or hide the popup for what is in the box and where the caret is. */
function updateSlashPopup() {
  const value = dom.input.value;
  if (slash.dismissed !== null && slash.dismissed !== value) slash.dismissed = null;
  const caretAt = dom.input.selectionStart === dom.input.selectionEnd ? dom.input.selectionStart : -1;
  const query = caretAt < 0 ? null : Commands.slashQuery(value, caretAt);
  if (query === null || slash.dismissed === value || dom.input.readOnly) return hideSlashPopup();
  const groups = Commands.groupCommands(Commands.matchCommands(availableCommands(), query));
  const matches = groups.flatMap((g) => g.items.map((c) => ({ ...c, group: g.group })));
  if (!matches.length) return hideSlashPopup();
  const was = slash.items[slash.index]?.name;
  slash.items = matches;
  const keep = matches.findIndex((c) => c.name === was);
  slash.index = keep >= 0 ? keep : 0;
  renderSlashRows();
}

function renderSlashRows() {
  const box = slashPopup();
  box.innerHTML = '';
  slash.items.forEach((c, i) => {
    if (c.group !== slash.items[i - 1]?.group) {
      const head = node('div', 'slash-group');
      head.setAttribute('role', 'presentation');
      head.textContent = c.group;
      box.appendChild(head);
    }
    const row = node('div', `slash-row${i === slash.index ? ' active' : ''}`);
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === slash.index));
    const name = node('span', 'slash-name');
    name.textContent = `/${c.name}`;
    row.appendChild(name);
    if (c.argumentHint) {
      const hint = node('span', 'slash-hint');
      hint.textContent = c.argumentHint;
      row.appendChild(hint);
    }
    const desc = node('span', 'slash-desc');
    desc.textContent = c.description || '';
    row.appendChild(desc);
    if (c.aliases?.length) row.title = `Also: ${c.aliases.map((a) => `/${a}`).join(', ')}`;
    row.addEventListener('click', () => completeSlash(i));
    box.appendChild(row);
  });
  box.style.setProperty('--slash-rows', String(SLASH_VISIBLE_ROWS));
  box.hidden = false;
  dom.input.setAttribute('aria-expanded', 'true');
  box.querySelectorAll('.slash-row')[slash.index]?.scrollIntoView({ block: 'nearest' });
}

/** Put `/name ` in the box in place of the typed word; the popup closes. */
function completeSlash(i = slash.index) {
  const c = slash.items[i];
  if (!c) return hideSlashPopup();
  const { text, caret } = Commands.complete(dom.input.value, c.name);
  dom.input.value = text;
  dom.input.setSelectionRange(caret, caret);
  hideSlashPopup();
  resizeInput();
  saveDraft(text);
  dom.input.focus();
}

/** Keys while the popup is open. True when the key was the popup's (so Enter does not send). */
function slashKeydown(e) {
  if (!slash.el || slash.el.hidden || e.isComposing) return false;
  const n = slash.items.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    slash.index = (slash.index + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    renderSlashRows();
    return true;
  }
  if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    completeSlash();
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    slash.dismissed = dom.input.value;
    hideSlashPopup();
    return true;
  }
  return false;
}

/** Listeners on the composer box; boot.js calls this once and routes keydown through `slashKeydown`. */
function wireSlashPopup() {
  dom.input.addEventListener('input', updateSlashPopup);
  dom.input.addEventListener('click', updateSlashPopup);
  // Caret moves by key (←, →, Home) can leave the first word.
  dom.input.addEventListener('keyup', (e) => {
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) updateSlashPopup();
  });
  dom.input.addEventListener('blur', hideSlashPopup);
}

/* ------------------------- local command output ------------------------- */

/**
 * What a local slash command printed (Claude Code ran it itself, no model
 * turn). A short line reads as a notice; anything longer as a quoted card.
 */
function addCommandOutput(text, laneKey = MAIN_LANE) {
  const clean = String(text || '')
    .replace(/<\/?local-command-(?:stdout|stderr)>/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .trim();
  if (!clean) return;
  sealStream(laneKey);
  if (!clean.includes('\n') && clean.length <= 200) {
    const notice = node('div', 'notice info command-output');
    notice.textContent = clean;
    appendTurn(laneKey, notice);
  } else {
    appendTurn(laneKey, quotedCard('Command output', clean));
  }
  autoScroll();
}
