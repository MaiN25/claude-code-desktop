'use strict';
/*
 * Sidebar rows: the building blocks every sidebar view draws with. A chat row
 * (with its branches nested under it), the row that opens in place for a
 * group or folder, "Show more" for long lists, the row menu button and drop
 * targets. Kept apart from sidebar.js so the views read as layout, not markup.
 */

/** "1 branch", "3 branches": copies of a chat up to a message, listed under it. */
const branchesLabel = (n) => `${n} ${n === 1 ? 'branch' : 'branches'}`;

/** Initials of the provider's name, for the row badge (the full name is its tooltip). */
const rowBadge = (id) => String(providerLabel(id)).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';

const byRecent = (a, b) => b.lastModified - a.lastModified;

const latestOf = (sessions) => sessions.reduce((t, s) => Math.max(t, s.lastModified || 0), 0) || null;

/** Folder rows by latest activity: the one worked in today comes first, not whichever name sorts first. */
const foldersByLatest = (sessions) =>
  Groups.projectRows(sessions).sort((a, b) => (latestOf(b.sessions) || 0) - (latestOf(a.sessions) || 0));

let sidebarChromeDone = false;
/** One-time icons for the sidebar's fixed buttons, drawn from the shared set. */
function setupSidebarChrome() {
  if (sidebarChromeDone) return;
  sidebarChromeDone = true;
  setupListKeys(dom.sessionList);
  const put = (id, name, size) => {
    const target = el(id);
    if (target) target.replaceChildren(icon(name, { size }));
  };
  put('new-group', 'tag', 15);
  put('refresh-sessions', 'refresh', 14);
  const plus = document.querySelector('#new-chat .nav-glyph');
  if (plus) plus.replaceChildren(icon('plus', { size: 16 }));
  const search = document.querySelector('.search-row .nav-glyph');
  if (search) search.replaceChildren(icon('search', { size: 15 }));
}

/* ------------------------------ chat rows ------------------------------ */

/** The row's meta line: provider badge, live dot, folder or branch, age, legs, branches. */
function sessionRowMeta(session, showProject, childCount) {
  const meta = node('span', 'session-meta');
  // With one provider the badge says nothing, so it is only drawn for two or more.
  if (state.profiles.length > 1) {
    const pill = node('span', 'pill');
    pill.dataset.provider = session.profileId;
    pill.textContent = rowBadge(session.profileId);
    pill.title = `Provider: ${providerLabel(session.profileId)}`;
    meta.appendChild(pill);
  }

  const status = state.liveStatus.get(sessionKey(session));
  if (status) {
    const dot = node('span', `live-dot ${status === 'working' ? 'working' : ''}`);
    dot.title = `live (${status})`;
    meta.appendChild(dot);
  }

  const where = node('span', 'session-cwd');
  // `HEAD` is what a detached checkout records, not a branch name anyone can
  // read, and it accounts for about half the history here. Show nothing rather
  // than spend the row's one meta slot saying "no branch".
  const branch = session.gitBranch && session.gitBranch !== 'HEAD' ? session.gitBranch : '';
  where.textContent = showProject ? shortPath(session.cwd) : branch;
  meta.appendChild(where);

  const when = node('span');
  when.textContent = relativeTime(session.lastModified);
  meta.appendChild(when);

  // A chat that compacted or resumed owns several transcripts. It is one row,
  // but say so rather than quietly dropping the other legs.
  if (session.legs > 1) {
    const badge = node('span', 'leg-count');
    badge.textContent = `${session.legs}×`;
    badge.title = `Continued ${session.legs} times (compacted or resumed)`;
    meta.appendChild(badge);
  }

  if (childCount) {
    const badge = node('span', 'child-count');
    badge.textContent = String(childCount);
    badge.title = `${branchesLabel(childCount)} of this chat`;
    meta.appendChild(badge);
  }
  return meta;
}

/** The row's tooltip: everything the row abbreviates, one fact a line. */
function sessionRowTooltip(session, childCount) {
  const group = groupOf(sessionKey(session));
  return [
    session.title,
    tilde(session.cwd),
    providerLabel(session.profileId),
    group ? `Group: ${group.name}` : null,
    session.aiSummary || null,
    session.legs > 1 ? `Continued ${session.legs} times (compacted or resumed)` : null,
    childCount ? branchesLabel(childCount) : null,
  ]
    .filter(Boolean)
    .join('\n');
}

function sessionItem(session, { showProject = true, childCount = 0 } = {}) {
  const item = node('button', 'session-item');
  item.dataset.sessionKey = sessionKey(session);
  item.draggable = !session.synthetic;
  if (session.synthetic ? session.conversationId === state.conversationId : session.sessionId === state.activeSessionId) item.classList.add('active');
  if (childCount) item.classList.add('is-parent');

  const title = node('span', 'session-title');
  title.textContent = session.title;
  item.append(title);
  if (session.aiSummary) {
    const summary = node('span', 'session-summary');
    summary.textContent = session.aiSummary;
    item.appendChild(summary);
  }
  item.appendChild(sessionRowMeta(session, showProject, childCount));
  item.title = sessionRowTooltip(session, childCount);

  item.addEventListener('click', () => {
    if (!session.synthetic) return openSession(session);
    // Not on disk yet: the chat is open here, or parked.
    const view = state.views.get(session.conversationId);
    if (view) resumeParked(view);
  });
  item.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(DRAG_SESSION, sessionKey(session));
    e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
  });
  item.addEventListener('dragend', () => item.classList.remove('dragging'));
  return item;
}

/** Label a branch caret for its state: open shows the branches, collapsed hides them. */
function setBranchCaret(caret, collapsed) {
  caret.title = collapsed ? 'Show branches' : 'Hide branches';
  caret.setAttribute('aria-label', caret.title);
  caret.setAttribute('aria-expanded', String(!collapsed));
}

/**
 * One row: caret, the chat itself, and its menu. `nest` false renders it as a
 * leaf even when it has children, which is what search results want.
 */
function renderSessionNode(session, container, { showProject = true, nest = true, exclude = null, within = null } = {}) {
  const children = nest ? childrenOf(session, exclude, within) : [];
  const key = sessionKey(session);
  // One row per chat per pass, whatever the data says. A chat belongs in one
  // place in the list, and the first place to claim it keeps it: groups are
  // drawn before folder rows, so a filed chat shows under its group. Without
  // this the same chat could be drawn by two different branches — the defect
  // this guards is cheap to reintroduce and hard to see in a long sidebar.
  if (state.shownThisPass.has(key)) return;
  state.shownThisPass.add(key);
  const collapsed = state.collapsedParents.has(key);

  const row = node('div', 'session-row');
  const caret = node('button', `session-caret${children.length ? '' : ' leaf'}${children.length && !collapsed ? ' open' : ''}`, children.length ? CARET_SVG : '');
  caret.tabIndex = -1;
  if (children.length) {
    setBranchCaret(caret, collapsed);
  } else {
    caret.setAttribute('aria-hidden', 'true');
  }

  const item = sessionItem(session, { showProject, childCount: children.length });
  // Its menu would act on a file that does not exist yet.
  if (session.synthetic) row.append(caret, item);
  else row.append(caret, item, attachMenu(row, () => sessionMenuItems(session), 'Chat options'));
  container.appendChild(row);

  if (!children.length) return;

  const kids = node('div', 'session-children');
  kids.hidden = collapsed;
  for (const child of children) renderSessionNode(child, kids, { showProject: false, exclude, within });
  container.appendChild(kids);

  caret.addEventListener('click', (e) => {
    e.stopPropagation();
    const nowCollapsed = !kids.hidden;
    kids.hidden = nowCollapsed;
    caret.classList.toggle('open', !nowCollapsed);
    setBranchCaret(caret, nowCollapsed);
    if (nowCollapsed) state.collapsedParents.add(key);
    else state.collapsedParents.delete(key);
    bridge.setPrefs({ collapsedParents: [...state.collapsedParents] });
  });
}

/**
 * A row's `⋯` menu button. It only appears on hover, so a right-click anywhere
 * on the row opens the same menu: that is where people look for Rename.
 */
function attachMenu(row, getItems, title = 'Options') {
  const button = node('button', 'row-menu');
  button.appendChild(icon('more', { size: 16 }));
  button.title = title;
  button.setAttribute('aria-label', title);
  // Not a Tab stop of its own: the list is one (see rovingList); the menu opens
  // from the keyboard with the context-menu key on the row.
  button.tabIndex = -1;
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(button, getItems());
  });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(button, getItems());
  });
  return button;
}

/** A target that accepts a dragged chat, a dragged group, or both. */
function dropTarget(element, { onSession = null, onGroup = null } = {}) {
  const accepts = (e) => {
    const types = [...e.dataTransfer.types];
    if (onSession && types.includes(DRAG_SESSION)) return 'session';
    if (onGroup && types.includes(DRAG_GROUP)) return 'group';
    return null;
  };
  element.addEventListener('dragover', (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    element.classList.add('drag-over');
  });
  element.addEventListener('dragleave', (e) => {
    if (!element.contains(e.relatedTarget)) element.classList.remove('drag-over');
  });
  element.addEventListener('drop', (e) => {
    const kind = accepts(e);
    if (!kind) return;
    e.preventDefault();
    e.stopPropagation();
    element.classList.remove('drag-over');
    const payload = e.dataTransfer.getData(kind === 'session' ? DRAG_SESSION : DRAG_GROUP);
    if (!payload) return;
    if (kind === 'session') onSession(payload);
    else onGroup(payload);
  });
}

/* --------------------------- rows that open in place --------------------------- */

const isOpen = (key) => state.openRows.has(key);
function setOpen(key, open) {
  if (open) state.openRows.add(key);
  else state.openRows.delete(key);
  bridge.setPrefs({ openRows: [...state.openRows] });
}

/** The clickable part of a tree row: caret, name, suffix, last activity, count. */
function treeRowButton({ label, suffix, count, when, title, open }) {
  const button = node('button', 'browse-main');
  button.appendChild(node('span', 'browse-caret', CARET_SVG));
  const text = node('span', 'browse-label');
  text.textContent = label;
  button.appendChild(text);
  if (suffix) {
    const extra = node('span', 'browse-suffix');
    extra.textContent = `· ${suffix}`;
    button.appendChild(extra);
  }
  // Last activity, so a closed row still says whether anything happened there.
  if (when) {
    const at = node('span', 'browse-when');
    at.textContent = relativeTime(when);
    button.appendChild(at);
  }
  if (count !== null) {
    const badge = node('span', 'browse-count');
    badge.textContent = String(count);
    button.appendChild(badge);
  }
  if (title) button.title = title;
  button.setAttribute('aria-expanded', String(Boolean(open)));
  return button;
}

/**
 * A row that opens in place: caret, name, count, optional menu, children below.
 * `renderBody` is called the first time the row opens rather than up front, so
 * a sidebar of 26 projects does not build every chat row to show a closed list.
 */
function treeRow(container, { label, suffix = null, count = null, when = null, openKey, title = null, onMenu = null, renderBody }) {
  const wrap = node('div', 'tree-node');
  const row = node('div', 'browse-row');
  const open = isOpen(openKey);
  if (open) wrap.classList.add('open');

  row.appendChild(treeRowButton({ label, suffix, count, when, title, open }));
  if (onMenu) row.appendChild(attachMenu(row, onMenu));

  const body = node('div', 'tree-body');
  body.hidden = !open;
  let built = open;
  if (open) renderBody(body);

  // The click lives on the row, not the button: `.browse-row` carries 6px of
  // side padding for the inset hover pill, and a click landing there would
  // otherwise hit a container with no handler. The menu button stops
  // propagation, so it keeps its own clicks.
  row.addEventListener('click', () => {
    const nowOpen = body.hidden;
    if (nowOpen && !built) {
      renderBody(body);
      built = true;
    }
    body.hidden = !nowOpen;
    wrap.classList.toggle('open', nowOpen);
    row.querySelector('.browse-main')?.setAttribute('aria-expanded', String(nowOpen));
    setOpen(openKey, nowOpen);
  });

  wrap.append(row, body);
  container.appendChild(wrap);
  return { wrap, row, body };
}

/** Rows a long group shows before "Show more"; a 99-chat group is a wall otherwise. */
const ROWS_BEFORE_MORE = 10;

/** Draw sessions into `into`, the newest ROWS_BEFORE_MORE first and the rest on request. */
function renderLimited(into, sessions, draw) {
  const head = sessions.slice(0, ROWS_BEFORE_MORE);
  const rest = sessions.slice(ROWS_BEFORE_MORE);
  for (const session of head) draw(session, into);
  if (!rest.length) return;
  const more = node('button', 'show-more');
  more.textContent = `Show ${rest.length} more`;
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const frag = document.createDocumentFragment();
    for (const session of rest) draw(session, frag);
    more.replaceWith(frag);
  });
  into.appendChild(more);
}

/* ------------------------ one Tab stop for the list ------------------------ */

/** What the arrow keys move between: chats, folder and group rows, "Show more", search hits. */
const LIST_STOPS = '.session-item, .browse-main, .show-more, .search-hit';

/** The stops that are on screen (not inside a closed row), in order. */
const visibleStops = (list) => [...list.querySelectorAll(LIST_STOPS)].filter((b) => b.offsetParent !== null);

/** Make `target` the list's one Tab stop. */
function setListStop(list, target) {
  for (const b of list.querySelectorAll(LIST_STOPS)) b.tabIndex = b === target ? 0 : -1;
}

/** After each render: the open chat is the Tab stop, else the first row. */
function resetListStops(list) {
  const stops = visibleStops(list);
  setListStop(list, stops.find((b) => b.classList.contains('active')) || stops[0] || null);
}

/**
 * Roving tabindex: Tab enters the chat list once and leaves it once, and
 * ArrowUp/Down/Home/End move inside. ArrowRight/Left open and close a chat's
 * branches or a folder or group row. Wired once; renders call resetListStops.
 */
function setupListKeys(list) {
  list.addEventListener('focusin', (e) => {
    if (e.target.matches?.(LIST_STOPS)) setListStop(list, e.target);
  });
  list.addEventListener('keydown', (e) => {
    const current = e.target.closest?.(LIST_STOPS);
    if (!current || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const stops = visibleStops(list);
    const at = stops.indexOf(current);
    let next = null;
    if (e.key === 'ArrowDown') next = stops[Math.min(stops.length - 1, at + 1)];
    else if (e.key === 'ArrowUp') next = stops[Math.max(0, at - 1)];
    else if (e.key === 'Home') next = stops[0];
    else if (e.key === 'End') next = stops[stops.length - 1];
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const wantOpen = e.key === 'ArrowRight';
      const toggle = current.classList.contains('browse-main') ? current : current.closest('.session-row')?.querySelector('.session-caret');
      if (toggle?.getAttribute('aria-expanded') === String(!wantOpen)) {
        e.preventDefault();
        toggle.click();
      }
      return;
    }
    else return;
    e.preventDefault();
    if (next) next.focus();
  });
}
