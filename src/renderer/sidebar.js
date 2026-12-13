'use strict';
/* Sidebar: chat list, groups, folders, archive, Tidy up, search. */

/* ------------------------------ sidebar ------------------------------ */

const sessionKey = (session) => `${session.profileId}:${session.sessionId}`;

/** Child sessions of a session, in the order the parent started them. */
function childrenOf(session, exclude, within) {
  const keys = state.childrenByParent.get(sessionKey(session));
  if (!keys) return [];
  return keys
    .filter((k) => (!exclude || !exclude.has(k)) && (!within || within.has(k)))
    .map((k) => state.sessionsByKey.get(k))
    .filter(Boolean);
}

/* ------------------------------- groups ------------------------------- */

const saveGroups = () => bridge.setPrefs({ groups: state.groups });

/** The group a session belongs to, or null. A session is in at most one. */
const groupOf = (key) => state.groups.find((g) => g.sessions.includes(key)) || null;

/** Every key claimed by any group, for pruning the ungrouped tree. */
const groupedKeys = () => new Set(state.groups.flatMap((g) => g.sessions));

const groupById = (id) => Groups.byId(state.groups, id);

/** Direct subgroups, in the order they were made. */
const childGroups = (parentId) => Groups.childGroups(state.groups, parentId);

/** "Payouts / Reviews" — used wherever a group needs to be named unambiguously. */
const groupPath = (group) => Groups.groupPath(state.groups, group);

/** True when `maybe` is `group` or sits anywhere beneath it. */
const inSubtree = (maybe, group) => Groups.inSubtree(state.groups, maybe, group);

/** Chats filed into a group or anywhere beneath it. */
const subtreeKeys = (group) => Groups.subtreeKeys(state.groups, group);

const normalizeGroups = (groups) => Groups.normalizeGroups(groups);

async function createGroup({ parentId = null, withKey = null } = {}) {
  const parent = parentId ? groupById(parentId) : null;
  const name = await askName(parent ? `New subgroup in "${parent.name}"` : 'New group', '', 'Create');
  if (!name) return;
  const group = {
    id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    parentId: parent ? parent.id : null,
    sessions: withKey ? [withKey] : [],
  };
  if (withKey) removeFromGroups(withKey, { save: false });
  state.groups.push(group);
  if (parent) state.collapsedGroups.delete(parent.id);
  await saveGroups();
  if (state.sidebarMode !== 'group') {
    state.sidebarMode = 'group';
    bridge.setPrefs({ sidebarMode: 'group' });
  }
  renderSessions();
}

async function renameGroup(group) {
  const name = await askName('Rename group', group.name, 'Rename');
  if (!name) return;
  group.name = name;
  await saveGroups();
  renderSessions();
}

/** Reparent a group. Refuses its own subtree, which would orphan the branch. */
async function moveGroup(group, parentId) {
  const parent = parentId ? groupById(parentId) : null;
  if (parent && inSubtree(parent, group)) return;
  group.parentId = parent ? parent.id : null;
  if (parent) state.collapsedGroups.delete(parent.id);
  await saveGroups();
  renderSessions();
}

/**
 * Deleting a group never deletes chats, and never silently deletes subgroups:
 * the subgroups move up to take its place.
 */
async function deleteGroup(group) {
  const subs = childGroups(group.id);
  const filed = group.sessions.length;
  const parent = groupById(group.parentId);
  const notes = [
    filed ? `${filed} chat${filed === 1 ? '' : 's'} will be ungrouped` : null,
    subs.length
      ? `${subs.length} subgroup${subs.length === 1 ? '' : 's'} will move ${parent ? `into "${parent.name}"` : 'to the top level'}`
      : null,
  ].filter(Boolean);
  const ok = await askConfirm(
    `Delete the group "${group.name}"?`,
    notes.length ? `${notes.join(', ')}. No chat is deleted.` : 'No chat is deleted.',
    'Delete group',
  );
  if (!ok) return;
  for (const sub of subs) sub.parentId = group.parentId || null;
  state.groups = state.groups.filter((g) => g !== group);
  state.collapsedGroups.delete(group.id);
  await saveGroups();
  renderSessions();
}

/** A session lives in one group, so adding removes it from any other. */
function removeFromGroups(key, { save = true } = {}) {
  for (const group of state.groups) {
    const at = group.sessions.indexOf(key);
    if (at !== -1) group.sessions.splice(at, 1);
  }
  if (save) saveGroups();
}

/**
 * Make a real group out of a folder row.
 *
 * A folder row is derived from each chat's `cwd`, not something the person
 * made, so it has no group to hang a subgroup off. Turning it into a group
 * once gives it everything a group has — subgroups, renaming, dragging — and
 * keeps the name and the chats it already showed.
 */
async function groupFromProject(project) {
  const name = await askName('New group from this folder', project.name, 'Create');
  if (!name) return;
  const keys = project.sessions.map(sessionKey);
  const group = {
    id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    parentId: null,
    sessions: keys,
  };
  for (const key of keys) removeFromGroups(key, { save: false });
  state.groups.push(group);
  state.collapsedGroups.delete(group.id);
  setOpen(`g:${group.id}`, true);
  await saveGroups();
  renderSessions();
}

/**
 * Bring over the groups made in Claude Desktop.
 *
 * Desktop keeps them in its own config file rather than in the session store,
 * which is why they did not follow the chats here. Each is imported once and
 * remembered by its Desktop id, so a group deleted here is not recreated on
 * the next launch. Purely additive: a chat already in a group of this app's
 * own is left where it is.
 */
async function importDesktopGroups() {
  const result = await bridge.desktopGroups();
  if (!result?.ok || !result.groups.length) return;

  const byId = new Map();
  for (const session of state.sessions) byId.set(session.sessionId, sessionKey(session));

  // A Desktop group with the same name as one made here is the same group:
  // fold the imported copy into it instead of showing the name twice.
  const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
  // Claude Desktop can itself hold two groups with one name (one per
  // workspace), so every same-named group at the same level becomes one here,
  // fed by all of its Desktop sources. A group made here is the one kept.
  const desktopIdsOf = (g) => [...new Set([...(g.desktopIds || []), ...(g.fromDesktop ? [g.fromDesktop] : [])])];
  let merged = 0;
  for (const group of [...state.groups]) {
    if (!state.groups.includes(group)) continue;
    const twins = state.groups.filter((g) => (g.parentId || null) === (group.parentId || null) && sameName(g.name, group.name));
    if (twins.length < 2) continue;
    const keep = twins.find((g) => !g.fromDesktop) || twins[0];
    const ids = new Set(desktopIdsOf(keep));
    for (const twin of twins) {
      if (twin === keep) continue;
      for (const key of twin.sessions) if (!keep.sessions.includes(key)) keep.sessions.push(key);
      for (const child of state.groups) if (child.parentId === twin.id) child.parentId = keep.id;
      for (const id of desktopIdsOf(twin)) ids.add(id);
      state.groups = state.groups.filter((g) => g !== twin);
      merged += 1;
    }
    keep.desktopIds = [...ids];
    keep.fromDesktop = keep.desktopIds[0] || null;
  }

  const taken = new Set(state.groups.flatMap((g) => g.sessions));

  let added = 0;
  let toppedUp = merged;
  for (const incoming of result.groups) {
    // Only chats this app can currently see can be placed, and the listing is
    // capped, so a member can be missing on one launch and present on the
    // next. An already-imported group is therefore topped up rather than
    // treated as finished.
    const keys = incoming.sessionIds
      .map((id) => byId.get(id))
      .filter((key) => key && !taken.has(key));
    let mine = state.groups.find((g) => desktopIdsOf(g).includes(incoming.id));
    if (!mine) {
      mine = state.groups.find((g) => !g.parentId && sameName(g.name, incoming.name)) || null;
      if (mine) {
        mine.desktopIds = [...desktopIdsOf(mine), incoming.id];
        mine.fromDesktop = mine.desktopIds[0];
        state.desktopGroupsSeen.add(incoming.id);
        toppedUp += 1; // the link itself is worth saving
      }
    }

    if (mine) {
      const fresh = keys.filter((key) => !mine.sessions.includes(key));
      if (!fresh.length) continue;
      mine.sessions.push(...fresh);
      for (const key of fresh) taken.add(key);
      toppedUp += fresh.length;
      continue;
    }
    // Seen before but gone: the group was deleted here, so leave it deleted.
    if (state.desktopGroupsSeen.has(incoming.id)) continue;
    state.desktopGroupsSeen.add(incoming.id);
    if (!keys.length) continue;
    state.groups.push({
      id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: incoming.name,
      parentId: null,
      sessions: keys,
      fromDesktop: incoming.id,
    });
    for (const key of keys) taken.add(key);
    added += 1;
  }

  await bridge.setPrefs({ desktopGroupsSeen: [...state.desktopGroupsSeen] });
  if (!added && !toppedUp) return;
  await saveGroups();
  renderSessions();
  if (added) {
    showResult(
      `Brought ${added} group${added === 1 ? '' : 's'} over from Claude Desktop.`,
      'They are in the Groups view.',
    );
  }
}

function projectMenuItems(project) {
  const items = [
    {
      label: `New group from this folder (${project.sessions.length} chats)`,
      action: () => groupFromProject(project),
    },
    { label: 'New group…', action: () => createGroup({}) },
  ];
  const targets = groupTargets({});
  if (targets.length) {
    items.push('sep', { heading: 'Move these chats to' });
    for (const target of targets) {
      items.push({
        label: groupPath(target),
        action: async () => {
          for (const session of project.sessions) {
            removeFromGroups(sessionKey(session), { save: false });
            if (!target.sessions.includes(sessionKey(session))) target.sessions.push(sessionKey(session));
          }
          await saveGroups();
          renderSessions();
        },
      });
    }
  }
  return items;
}

async function addToGroup(group, key) {
  if (group.sessions.includes(key)) return;
  removeFromGroups(key, { save: false });
  group.sessions.push(key);
  await saveGroups();
  renderSessions();
}

async function ungroup(key) {
  removeFromGroups(key, { save: false });
  await saveGroups();
  renderSessions();
}


/* ------------------------------ rendering ------------------------------ */

function sessionItem(session, { showProject = true, childCount = 0 } = {}) {
  const item = node('button', 'session-item');
  item.dataset.sessionKey = sessionKey(session);
  item.draggable = true;
  if (session.sessionId === state.activeSessionId) item.classList.add('active');
  if (childCount) item.classList.add('is-parent');

  const title = node('span', 'session-title');
  title.textContent = session.title;

  const meta = node('span', 'session-meta');
  const pill = node('span', `pill ${session.profileId}`);
  pill.textContent = providerBadge(session.profileId);
  meta.appendChild(pill);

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
    badge.title = `One chat across ${session.legs} sessions (compacted or resumed)`;
    meta.appendChild(badge);
  }

  if (childCount) {
    const badge = node('span', 'child-count');
    badge.textContent = String(childCount);
    badge.title = `${childCount} session${childCount === 1 ? '' : 's'} started from this one`;
    meta.appendChild(badge);
  }

  item.append(title);
  if (session.aiSummary) {
    const summary = node('span', 'session-summary');
    summary.textContent = session.aiSummary;
    item.appendChild(summary);
  }
  item.appendChild(meta);
  const group = groupOf(sessionKey(session));
  item.title = [
    session.title,
    tilde(session.cwd),
    providerLabel(session.profileId),
    group ? `group: ${group.name}` : null,
    session.aiSummary || null,
    session.legs > 1 ? `one chat across ${session.legs} sessions` : null,
    childCount ? `${childCount} linked session${childCount === 1 ? '' : 's'}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  item.addEventListener('click', () => openSession(session));
  item.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(DRAG_SESSION, sessionKey(session));
    e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
  });
  item.addEventListener('dragend', () => item.classList.remove('dragging'));
  return item;
}

/** Per-chat `···` menu: grouping first, then rename and delete. */
function sessionMenuItems(session) {
  const key = sessionKey(session);
  const current = groupOf(key);
  const pinned = state.pinned.has(key);
  const items = [
    { label: pinned ? 'Unpin' : 'Pin to top', action: () => setPinned(key, !pinned) },
    'sep',
    { heading: 'Add to group' },
  ];
  for (const group of groupTargets()) {
    if (group === current) continue;
    items.push({ label: groupPath(group), action: () => addToGroup(group, key) });
  }
  items.push({ label: 'New group\u2026', action: () => createGroup({ withKey: key }) });
  if (current) {
    items.push({
      label: `New subgroup in "${current.name}"\u2026`,
      action: () => createGroup({ parentId: current.id, withKey: key }),
    });
  }
  if (current) items.push({ label: `Remove from "${current.name}"`, action: () => ungroup(key) });
  items.push('sep');
  const archived = state.archived.has(key);
  items.push({
    label: archived ? 'Unarchive chat' : 'Archive chat',
    action: () => setArchived([key], !archived),
  });
  items.push({
    label: 'Done (archive and compress)…',
    action: () => markDone([session]),
  });
  items.push({
    label: session.aiSummary ? 'Refresh summary' : 'Summarize chat',
    action: async () => {
      const result = await bridge.summarizeChat({ profileId: session.profileId, sessionId: session.sessionId });
      if (!result.ok) return showBanner(result.error, result.remedy);
      session.aiSummary = result.summary;
      recordSpend(result.costUsd, null, { kind: 'summary' });
      renderSpend();
      state.sidebarSig = '';
      renderSessions();
    },
  });
  items.push({
    label: 'Generate artifact…',
    action: () => generateArtifact(session),
  });
  items.push({
    label: 'Rename chat…',
    action: async () => {
      const title = await askName('Rename chat', session.title, 'Rename');
      if (!title) return;
      const result = await bridge.renameSession({ profileId: session.profileId, sessionId: session.sessionId, title });
      if (!result.ok) return showBanner(result.error, result.remedy);
      session.title = title;
      renderSessions();
    },
  });
  items.push({
    label: 'Delete chat',
    danger: true,
    action: async () => {
      const ok = await askConfirm('Delete this chat?', session.title, 'Delete chat');
      if (!ok) return;
      const result = await bridge.deleteSession({ profileId: session.profileId, sessionId: session.sessionId });
      if (!result.ok) return showBanner(result.error, result.remedy);
      removeFromGroups(key);
      refreshSessions();
    },
  });
  return items;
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
  const caret = node('button', `session-caret${children.length ? '' : ' leaf'}`);
  caret.textContent = children.length ? (collapsed ? '▸' : '▾') : '·';
  if (children.length) caret.title = collapsed ? 'Show linked sessions' : 'Hide linked sessions';

  const menuBtn = node('button', 'row-menu');
  menuBtn.textContent = '⋯';
  menuBtn.title = 'Chat options';
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(menuBtn, sessionMenuItems(session));
  });

  // The `⋯` button only appears on hover, so a right-click anywhere on the row
  // opens the same menu — that is where people look for Rename.
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(menuBtn, sessionMenuItems(session));
  });

  row.append(caret, sessionItem(session, { showProject, childCount: children.length }), menuBtn);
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
    caret.textContent = nowCollapsed ? '▸' : '▾';
    caret.title = nowCollapsed ? 'Show linked sessions' : 'Hide linked sessions';
    if (nowCollapsed) state.collapsedParents.add(key);
    else state.collapsedParents.delete(key);
    bridge.setPrefs({ collapsedParents: [...state.collapsedParents] });
  });
}

/**
 * Children are shown under their parent, so they are not also top-level — but
 * only when that parent is itself in this view. A chat whose parent lives in
 * another project would otherwise be filtered out of both places and disappear.
 */
function rootsWithin(list) {
  const present = new Set(list.map(sessionKey));
  return list.filter((s) => {
    const parent = state.parentByChild.get(sessionKey(s));
    return !parent || !present.has(parent);
  });
}
const topLevel = (list) => rootsWithin(list);

/** A small uppercase section label, shared by Pinned and the date buckets. */
function sectionHeader(label) {
  const header = node('div', 'session-group');
  header.textContent = label;
  dom.sessionList.appendChild(header);
  return header;
}

const isPinned = (session) => state.pinned.has(sessionKey(session));

async function setPinned(key, pinned) {
  if (pinned) state.pinned.add(key);
  else state.pinned.delete(key);
  await bridge.setPrefs({ pinned: [...state.pinned] });
  renderSessions();
}

/**
 * The default sidebar, laid out the way Claude Desktop's is: Pinned first, then
 * your groups as sections that open in place, then everything else by day.
 * Groups and pins live in this app's own prefs, so this works on any machine,
 * with or without Claude Desktop installed.
 */
function renderSessionsByDate(list, { flat = false } = {}) {
  if (!flat) {
    const pinned = list.filter(isPinned).sort(byRecent);
    if (pinned.length) {
      sectionHeader('Pinned');
      for (const session of pinned) renderSessionNode(session, dom.sessionList, { nest: false });
    }

    const roots = childGroups(null);
    const filed = new Set();
    let sectioned = false;
    for (const group of roots) {
      const keys = new Set(subtreeKeys(group));
      const members = list.filter((s) => keys.has(sessionKey(s)) && !isPinned(s)).sort(byRecent);
      for (const s of members) filed.add(sessionKey(s));
      if (!sectioned) {
        sectionHeader('Groups');
        sectioned = true;
      }
      const { row } = treeRow(dom.sessionList, {
        label: group.name,
        count: members.length,
        when: latestOf(members),
        openKey: `g:${group.id}`,
        onMenu: () => groupMenuItems(group),
        renderBody: (body) => {
          if (!members.length) {
            const empty = node('div', 'tree-empty muted small');
            empty.textContent = 'Drag chats here';
            body.appendChild(empty);
          }
          renderLimited(body, members, (session, target) => renderSessionNode(session, target, { nest: false }));
        },
      });
      dropTarget(row, { onSession: (key) => addToGroup(group, key) });
    }
    list = list.filter((s) => !isPinned(s) && !filed.has(sessionKey(s)));
  }

  let group = null;
  for (const session of flat ? list : topLevel(list)) {
    const label = dayGroup(session.lastModified);
    if (label !== group) {
      group = label;
      const header = node('div', 'session-group');
      header.textContent = label;
      dom.sessionList.appendChild(header);
    }
    renderSessionNode(session, dom.sessionList, { nest: !flat });
  }
}

function renderSessionsByProject(list, { flat = false } = {}) {
  const groups = new Map();
  for (const session of list) {
    const key = projectRootOf(session.cwd) || '(no folder)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(session);
  }
  const ordered = [...groups.entries()].sort(
    (a, b) => Math.max(...b[1].map((s) => s.lastModified)) - Math.max(...a[1].map((s) => s.lastModified)),
  );

  for (const [root, sessions] of ordered) {
    const collapsed = state.collapsedProjects.has(root);
    const wrap = node('div', 'project-group');

    const head = node('button', 'project-head');
    const caret = node('span', 'project-caret');
    caret.textContent = collapsed ? '▸' : '▾';
    const name = node('span', 'project-name');
    name.textContent = root === '(no folder)' ? root : baseName(root) || root;
    const count = node('span', 'project-count');
    count.textContent = String(sessions.length);
    head.append(caret, name, count);
    head.title = tilde(root);


    const body = node('div', 'project-body');
    body.hidden = collapsed;
    const path = node('div', 'project-path');
    path.textContent = tilde(root);
    body.appendChild(path);
    const roots = flat ? sessions : rootsWithin(sessions);
    const within = new Set(sessions.map(sessionKey));
    for (const session of roots.sort((a, b) => b.lastModified - a.lastModified)) {
      renderSessionNode(session, body, { showProject: false, nest: !flat, within });
    }

    head.addEventListener('click', () => {
      const nowCollapsed = !body.hidden;
      body.hidden = nowCollapsed;
      caret.textContent = nowCollapsed ? '▸' : '▾';
      if (nowCollapsed) state.collapsedProjects.add(root);
      else state.collapsedProjects.delete(root);
      bridge.setPrefs({ collapsedProjects: [...state.collapsedProjects] });
    });

    wrap.append(head, body);
    dom.sessionList.appendChild(wrap);
  }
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

/** Every group a chat or group could be filed into, deepest paths included. */
const groupTargets = (opts) => Groups.groupTargets(state.groups, opts);

function groupMenuItems(group) {
  const items = [
    { label: 'New subgroup…', action: () => createGroup({ parentId: group.id }) },
    { label: 'Rename group…', action: () => renameGroup(group) },
  ];
  // A group cannot move into itself or its own subtree.
  const targets = groupTargets({ exclude: group });
  if (targets.length || group.parentId) {
    items.push('sep', { heading: 'Move group to' });
    if (group.parentId) items.push({ label: 'Top level', action: () => moveGroup(group, null) });
    for (const target of targets) {
      if (target.id === group.parentId) continue;
      items.push({ label: groupPath(target), action: () => moveGroup(group, target.id) });
    }
  }
  items.push('sep', { label: 'Delete group', danger: true, action: () => deleteGroup(group) });
  return items;
}

/** One group header plus its subgroups and chats, recursively. */
function renderGroupNode(group, container, { list, flat, depth = 0 }) {
  const collapsed = state.collapsedGroups.has(group.id);
  const subs = childGroups(group.id);
  const members = group.sessions.map((k) => list.get(k)).filter(Boolean);
  const total = [...subtreeKeys(group)].filter((k) => list.has(k)).length;

  const wrap = node('div', `project-group group-group${depth ? ' is-sub' : ''}`);
  const head = node('div', 'project-head group-head');
  head.draggable = true;

  const caret = node('span', 'project-caret');
  caret.textContent = collapsed ? '▸' : '▾';
  const name = node('span', 'project-name');
  name.textContent = group.name;
  const count = node('span', 'project-count');
  count.textContent = String(total);
  if (total !== members.length) count.title = `${members.length} here, ${total} including subgroups`;

  const menuBtn = node('button', 'row-menu');
  menuBtn.textContent = '⋯';
  menuBtn.title = 'Group options';
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(menuBtn, groupMenuItems(group));
  });

  head.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(menuBtn, groupMenuItems(group));
  });

  head.append(caret, name, count, menuBtn);
  head.title = `${groupPath(group)}\nDrag a chat or group here`;

  const body = node('div', 'project-body');
  body.hidden = collapsed;
  if (!subs.length && !members.length) {
    const hint = node('div', 'group-empty');
    hint.textContent = 'Drag chats or groups here, or use the ⋯ menu.';
    body.appendChild(hint);
  }
  for (const sub of subs) renderGroupNode(sub, body, { list, flat, depth: depth + 1 });
  for (const session of members) renderSessionNode(session, body, { showProject: true, nest: !flat });

  const toggle = () => {
    const nowCollapsed = !body.hidden;
    body.hidden = nowCollapsed;
    caret.textContent = nowCollapsed ? '▸' : '▾';
    if (nowCollapsed) state.collapsedGroups.add(group.id);
    else state.collapsedGroups.delete(group.id);
    bridge.setPrefs({ collapsedGroups: [...state.collapsedGroups] });
  };
  caret.addEventListener('click', toggle);
  name.addEventListener('click', toggle);
  count.addEventListener('click', toggle);

  head.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(DRAG_GROUP, group.id);
    e.dataTransfer.effectAllowed = 'move';
    head.classList.add('dragging');
  });
  head.addEventListener('dragend', () => head.classList.remove('dragging'));

  const handlers = {
    onSession: (key) => addToGroup(group, key),
    onGroup: (id) => {
      const moving = groupById(id);
      if (moving && moving !== group) moveGroup(moving, group.id);
    },
  };
  dropTarget(head, handlers);
  dropTarget(body, handlers);

  wrap.append(head, body);
  container.appendChild(wrap);
}

/* ------------------------------ resizing ------------------------------ */

const PANE_LIMITS = {
  sidebar: { min: 190, max: 520, base: 260 },
  panel: { min: 230, max: 560, base: 300 },
};

/** The narrowest the chat column is allowed to get before the panes give way. */
const CHAT_MIN_WIDTH = 440;

/**
 * Lay out both side panes, shrinking them when the window cannot spare the
 * width they ask for.
 *
 * Widths were clamped only against their own min and max, never against the
 * window: a sidebar dragged to 520 and a panel to 440 left the chat a 210px
 * ribbon in an 1180px window, with the folder chip spilling under the panel.
 * The dragged width stays in prefs and comes back when the window grows; the
 * panel yields first, being the secondary pane.
 */
function layoutPanes() {
  const chrome = [dom.sidebarResizer, dom.panelResizer]
    .reduce((n, el) => n + (el && el.offsetParent ? el.offsetWidth : 0), 0);
  const budget = window.innerWidth - chrome - CHAT_MIN_WIDTH;
  const shown = (name) => !dom.app.classList.contains(`${name}-hidden`);
  let sidebar = shown('sidebar') ? state.sidebarWidth : 0;
  let panel = shown('panel') ? state.panelWidth : 0;
  let over = sidebar + panel - budget;
  if (over > 0) {
    const fromPanel = Math.min(over, Math.max(0, panel - PANE_LIMITS.panel.min));
    panel -= fromPanel;
    over -= fromPanel;
  }
  if (over > 0) sidebar -= Math.min(over, Math.max(0, sidebar - PANE_LIMITS.sidebar.min));
  for (const [element, width] of [[dom.sidebar, sidebar], [dom.panel, panel]]) {
    element.style.flex = `0 0 ${Math.round(width)}px`;
    element.style.width = `${Math.round(width)}px`;
  }
}

function setPaneWidth(which, width, { save = true } = {}) {
  const limits = PANE_LIMITS[which];
  const clamped = Math.round(Math.min(limits.max, Math.max(limits.min, width)));
  state[`${which}Width`] = clamped;
  layoutPanes();
  if (save) bridge.setPrefs({ [`${which}Width`]: clamped });
  return clamped;
}

/**
 * Drag to resize, double-click to reset, arrow keys for fine adjustment.
 * The sidebar grows rightward and the panel leftward, hence the sign flip.
 */
function wireResizer(handle, which) {
  const sign = which === 'sidebar' ? 1 : -1;
  let startX = 0;
  let startWidth = 0;

  const onMove = (e) => setPaneWidth(which, startWidth + sign * (e.clientX - startX), { save: false });
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    document.body.classList.remove('resizing');
    handle.classList.remove('dragging');
    bridge.setPrefs({ [`${which}Width`]: state[`${which}Width`] });
  };

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    startX = e.clientX;
    startWidth = (which === 'sidebar' ? dom.sidebar : dom.panel).getBoundingClientRect().width;
    document.body.classList.add('resizing');
    handle.classList.add('dragging');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  handle.addEventListener('dblclick', () => setPaneWidth(which, PANE_LIMITS[which].base));

  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 24 : 8;
    if (e.key === 'ArrowLeft') setPaneWidth(which, state[`${which}Width`] - sign * step);
    else if (e.key === 'ArrowRight') setPaneWidth(which, state[`${which}Width`] + sign * step);
    else return;
    e.preventDefault();
  });
}

/* ------------------------------ archiving ------------------------------ */

/** A chat untouched for this long is offered for archiving. */
const STALE_DAYS = 7;
const STALE_MS = STALE_DAYS * 24 * 60 * 60 * 1000;


const isArchived = (session) => state.archived.has(sessionKey(session));

const saveArchive = () =>
  bridge.setPrefs({ archived: [...state.archived], archiveDecisions: state.archiveDecisions });

/** Chats idle past the cutoff that the user has not already ruled on. */
function staleSessions() {
  const now = Date.now();
  return state.sessions
    .filter((session) => {
      const key = sessionKey(session);
      if (state.archived.has(key)) return false;
      if (state.pinned.has(key)) return false;
      if (key === `${state.activeProfileId}:${state.activeSessionId}`) return false;
      if (findView((v) => `${v.saved.activeProfileId || v.saved.profileId}:${v.saved.activeSessionId}` === key)) return false;
      if (now - session.lastModified < STALE_MS) return false;
      const decision = state.archiveDecisions[key];
      if (decision?.action === 'keep') return false;
      // "Not now" goes quiet for another full cutoff before asking again.
      if (decision?.action === 'snooze' && now - decision.at < STALE_MS) return false;
      return true;
    })
    .sort((a, b) => a.lastModified - b.lastModified);
}

async function setArchived(keys, archived) {
  for (const key of keys) {
    if (archived) state.archived.add(key);
    else state.archived.delete(key);
  }
  await saveArchive();
  renderSessions();
}

/**
 * Ask about every idle chat at once. One prompt per chat would mean dozens of
 * dialogs on a busy history, so they are offered as a single checklist.
 */
/** Kept for the View menu's old name: opens the Tidy up review. */
const promptStale = () => openTidyUp();

/** Chats Claude Desktop archived that this app has not yet followed. */
const desktopArchivedPending = () =>
  state.sessions.filter((s) => s.archivedInDesktop && !state.archived.has(sessionKey(s)) && !state.desktopArchiveSeen.has(sessionKey(s)));

/** The quiet sidebar link that replaces the launch pop-up. */
function renderTidyLink() {
  const link = el('tidy-link');
  if (!link) return;
  const n = staleSessions().length + desktopArchivedPending().length;
  link.hidden = !n;
  link.textContent = `${n} idle · Tidy up`;
}

const TIDY_BUCKETS = [
  { label: 'Idle over a month', min: 30 },
  { label: 'Idle 2–4 weeks', min: 14 },
  { label: `Idle ${STALE_DAYS}–14 days`, min: STALE_DAYS },
];

/**
 * Review idle chats in one place, when you choose to: each can be kept,
 * archived (hidden, nothing deleted) or marked Done (archived, compressed,
 * and its worktree offered for removal when that is safe). Nothing happens
 * until Apply.
 */
function openTidyUp() {
  const stale = staleSessions();
  const fromDesktop = desktopArchivedPending();
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet worktrees-sheet');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());

  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Tidy up idle chats';
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.addEventListener('click', close);
  head.append(h, x);
  const sub = node('p', 'muted small');
  sub.textContent = stale.length || fromDesktop.length
    ? 'Archive hides a chat (nothing deleted). Done also compresses it to about a third and offers to remove its worktree when nothing in it would be lost. Pinned chats never show here.'
    : `No chat has been idle for ${STALE_DAYS} days. Nothing to tidy.`;
  sheet.append(head, sub);

  const choice = new Map(); // key -> 'keep' | 'archive' | 'done'
  const list = node('div', 'wt-list');
  const now = Date.now();
  const section = (label, sessions, defaultAction) => {
    if (!sessions.length) return;
    const bar = node('div', 'tidy-section');
    const name = node('span', 'session-group');
    name.textContent = `${label} · ${sessions.length}`;
    const all = node('select', 'meta-select');
    for (const [v, t] of [['', 'Set all…'], ['keep', 'Keep all'], ['archive', 'Archive all'], ['done', 'Done all']]) {
      const o = node('option');
      o.value = v;
      o.textContent = t;
      all.appendChild(o);
    }
    bar.append(name, all);
    list.appendChild(bar);
    const selects = [];
    for (const s of sessions) {
      const key = sessionKey(s);
      choice.set(key, defaultAction);
      const row = node('div', 'tidy-row');
      const title = node('span', 'wt-name');
      title.textContent = s.title;
      const meta = node('span', 'wt-meta');
      const wt = worktreeNameOf(s.cwd);
      meta.textContent = [relativeTime(s.lastModified), shortPath(s.cwd), s.fileSize ? bytes(s.fileSize) : '', wt ? `worktree ${wt}` : '']
        .filter(Boolean)
        .join(' · ');
      const pick = node('select', 'meta-select');
      for (const [v, t] of [['keep', 'Keep'], ['archive', 'Archive'], ['done', 'Done']]) {
        const o = node('option');
        o.value = v;
        o.textContent = t;
        pick.appendChild(o);
      }
      pick.value = defaultAction;
      pick.addEventListener('change', () => {
        choice.set(key, pick.value);
        update();
      });
      selects.push([key, pick]);
      const text = node('div', 'tidy-text');
      text.append(title, meta);
      row.append(text, pick);
      list.appendChild(row);
    }
    all.addEventListener('change', () => {
      if (!all.value) return;
      for (const [key, pick] of selects) {
        pick.value = all.value;
        choice.set(key, all.value);
      }
      all.value = '';
      update();
    });
  };
  section('Archived in Claude Desktop', fromDesktop, 'archive');
  for (const bucket of TIDY_BUCKETS) {
    const upper = TIDY_BUCKETS[TIDY_BUCKETS.indexOf(bucket) - 1]?.min ?? Infinity;
    section(bucket.label, stale.filter((s) => {
      const days = (now - s.lastModified) / 86400000;
      return days >= bucket.min && days < upper;
    }), 'keep');
  }
  sheet.appendChild(list);

  const actions = node('div', 'pf-actions');
  const snooze = node('button', 'btn btn-ghost btn-sm');
  snooze.textContent = 'Not now';
  snooze.title = 'Hide the Tidy up link for these until another week passes';
  const spacer = node('div', 'spacer');
  const apply = node('button', 'btn btn-accent btn-sm');
  const update = () => {
    const counts = { archive: 0, done: 0 };
    for (const v of choice.values()) if (v in counts) counts[v] += 1;
    apply.disabled = !counts.archive && !counts.done;
    apply.textContent = apply.disabled ? 'Apply' : `Apply · ${counts.archive} archive, ${counts.done} done`;
  };
  update();
  snooze.addEventListener('click', async () => {
    const at = Date.now();
    for (const s of stale) state.archiveDecisions[sessionKey(s)] = { action: 'snooze', at };
    await saveArchive();
    close();
    renderTidyLink();
  });
  apply.addEventListener('click', async () => {
    const at = Date.now();
    const done = [];
    for (const [key, v] of choice) {
      state.desktopArchiveSeen.add(key);
      if (v === 'keep') state.archiveDecisions[key] = { action: 'keep', at };
      if (v === 'archive' || v === 'done') state.archived.add(key);
      if (v === 'done') done.push(state.sessionsByKey.get(key));
    }
    await saveArchive();
    bridge.setPrefs({ desktopArchiveSeen: [...state.desktopArchiveSeen] });
    close();
    renderSessions();
    if (done.filter(Boolean).length) await markDone(done.filter(Boolean), { confirm: false });
  });
  actions.append(snooze, spacer, apply);
  sheet.appendChild(actions);
}

/**
 * Done with a chat: archive it, compress its transcripts, and offer to remove
 * the worktree it ran in when nothing there would be lost.
 */
async function markDone(sessions, { confirm = true } = {}) {
  for (const s of sessions) state.archived.add(sessionKey(s));
  await saveArchive();
  renderSessions();
  await compressSessions(sessions, { confirm });
  const keys = new Set(sessions.map(sessionKey));
  if (!sessions.some((s) => worktreeNameOf(s.cwd))) return;
  const scan = await bridge.scanWorktrees();
  if (!scan.ok) return;
  const safe = scan.items.filter((i) => i.action !== 'keep' && i.chats.some((c) => keys.has(c.key)));
  const kept = scan.items.filter((i) => i.action === 'keep' && i.chats.some((c) => keys.has(c.key)));
  if (!safe.length) {
    if (kept.length) showBanner(`Kept ${kept.length} worktree${kept.length === 1 ? '' : 's'}: ${kept[0].reasons.join(', ')}.`, null, { info: true });
    return;
  }
  const size = safe.reduce((n, i) => n + (i.size || 0), 0);
  const ok = await askConfirm(
    `Also remove ${safe.length} worktree${safe.length === 1 ? '' : 's'}?`,
    `${safe.map((i) => i.branch || baseName(i.path)).join(', ')} (${bytes(size)}). Nothing uncommitted, every commit is on a remote, and no chat runs there. Removal is never forced.`,
    'Remove worktrees',
  );
  if (!ok) return;
  const r = await bridge.removeWorktrees({ items: safe.map(({ repo, path, branch }) => ({ repo, path, branch })) });
  const removed = r.ok ? r.results.filter((x) => x.ok).length : 0;
  if (r.ok && removed === safe.length) showResult(`Removed ${removed} worktree${removed === 1 ? '' : 's'}.`);
  else showBanner(`Removed ${removed} of ${safe.length} worktree${safe.length === 1 ? '' : 's'}.`, r.ok ? r.results.find((x) => !x.ok)?.error : r.error);
}

/* --------------------------- groups (disclosure tree) --------------------------- */

/** Projects as index rows, disambiguated by parent when two share a name. */
function projectRows(sessions) {
  const byRoot = new Map();
  for (const session of sessions) {
    const root = projectRootOf(session.cwd) || '(no folder)';
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(session);
  }
  const base = (root) => (root === '(no folder)' ? root : baseName(root) || root);
  const counts = new Map();
  for (const root of byRoot.keys()) counts.set(base(root), (counts.get(base(root)) || 0) + 1);

  return [...byRoot.entries()]
    .map(([root, items]) => {
      const name = base(root);
      // "server · GF4" when the folder name alone would be ambiguous.
      const parent = pathParts(root).slice(-2, -1)[0];
      return {
        kind: 'project',
        id: root,
        name,
        suffix: counts.get(name) > 1 && parent ? parent : null,
        sessions: items,
      };
    })
    .sort((a, b) => {
      // Plain code-unit order on the lowercased name, so ".claude" leads the
      // letters rather than being collated as "claude"; the catch-all sinks.
      if (a.id === '(no folder)') return 1;
      if (b.id === '(no folder)') return -1;
      const x = a.name.toLowerCase(), y = b.name.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
}

const byRecent = (a, b) => b.lastModified - a.lastModified;

const isOpen = (key) => state.openRows.has(key);
function setOpen(key, open) {
  if (open) state.openRows.add(key);
  else state.openRows.delete(key);
  bridge.setPrefs({ openRows: [...state.openRows] });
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

  const button = node('button', 'browse-main');
  const caret = node('span', 'browse-caret', CARET_SVG);
  button.appendChild(caret);
  const text = node('span', 'browse-label');
  text.textContent = label;
  button.appendChild(text);
  if (suffix) {
    const extra = node('span', 'browse-suffix');
    extra.textContent = `\u00b7 ${suffix}`;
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
  row.appendChild(button);

  if (onMenu) {
    const menuBtn = node('button', 'row-menu');
    menuBtn.textContent = '\u22ef';
    menuBtn.title = 'Options';
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMenu(menuBtn, onMenu());
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMenu(menuBtn, onMenu());
    });
    row.appendChild(menuBtn);
  }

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

const latestOf = (sessions) => sessions.reduce((t, s) => Math.max(t, s.lastModified || 0), 0) || null;

/** Close every open row in the sidebar: groups, folders, Archived, linked chats. */
function collapseSidebar() {
  state.openRows.clear();
  for (const s of state.sessions) if (state.childrenByParent.has(sessionKey(s))) state.collapsedParents.add(sessionKey(s));
  bridge.setPrefs({ openRows: [], collapsedParents: [...state.collapsedParents] });
  renderSessions();
}

/** Open every group (folders stay closed: opening 26 of them is noise). */
function expandGroups() {
  for (const group of state.groups) state.openRows.add(`g:${group.id}`);
  bridge.setPrefs({ openRows: [...state.openRows] });
  renderSessions();
}

/** Fold or unfold every step group, turn and card in the transcript. */
function setTranscriptOpen(open) {
  for (const work of dom.messages.querySelectorAll('.work')) {
    work.classList.toggle('open', open);
    work.querySelector(':scope > .work-body').hidden = !open;
  }
  for (const steps of dom.messages.querySelectorAll('.steps')) {
    steps.classList.toggle('open', open);
    steps.querySelector(':scope > .steps-body').hidden = !open;
  }
  if (!open) {
    for (const card of dom.messages.querySelectorAll('.card')) {
      const body = card.querySelector(':scope > .card-body');
      const icon = card.querySelector(':scope > .card-head > .card-icon');
      if (body) body.hidden = true;
      if (icon) icon.textContent = '▸';
    }
  }
}

/**
 * Show or hide Archived, from the View menu. Off by default: archived chats are
 * put away, so a permanent row for them is clutter in a list of live work.
 */
function toggleArchived(show = !state.showArchived) {
  state.showArchived = show;
  const patch = { showArchived: show };
  if (show) {
    state.sidebarMode = 'group';
    state.filter = '';
    dom.sessionSearch.value = '';
    state.openRows.add('archived');
    patch.sidebarMode = 'group';
    patch.openRows = [...state.openRows];
  }
  bridge.setPrefs(patch);
  renderSessions();
  if (!show) return;
  // Archived sits last, so its chats open below the fold. scrollIntoView
  // overshoots and leaves the heading off-screen, so place the row by hand.
  const row = dom.sessionList.querySelector('.tree-node.archived .browse-row');
  if (row) {
    dom.sessionList.scrollTop +=
      row.getBoundingClientRect().top - dom.sessionList.getBoundingClientRect().top;
  }
}

/** Groups, then projects, then anything archived \u2014 each opening in place. */
function renderGroupsTree(list, { flat }) {
  const byKey = new Map(list.map((s) => [sessionKey(s), s]));
  const grouped = groupedKeys();

  const groupNode = (container, group) => {
    const inGroup = [...subtreeKeys(group)].map((k) => byKey.get(k)).filter(Boolean);
    const total = inGroup.length;
    const { row, body } = treeRow(container, {
      label: group.name,
      count: total || null,
      when: latestOf(inGroup),
      openKey: `g:${group.id}`,
      onMenu: () => groupMenuItems(group),
      renderBody: (into) => {
        for (const sub of childGroups(group.id)) groupNode(into, sub);
        const members = group.sessions.map((k) => byKey.get(k)).filter(Boolean);
        // A chat linked beneath a member but filed in another group belongs
        // under that group, not nested here as well.
        const own = subtreeKeys(group);
        const elsewhere = new Set([...grouped].filter((k) => !own.has(k)));
        renderLimited(into, members.sort(byRecent), (session, target) =>
          renderSessionNode(session, target, { nest: !flat, exclude: elsewhere }),
        );
        if (!members.length && !childGroups(group.id).length) {
          const hint = node('div', 'group-empty');
          hint.textContent = 'Drag chats here, or use a chat\u2019s \u22ef menu.';
          into.appendChild(hint);
        }
        dropTarget(into, { onSession: (key) => addToGroup(group, key) });
      },
    });
    dropTarget(row, {
      onSession: (key) => addToGroup(group, key),
      onGroup: (id) => {
        const moving = groupById(id);
        if (moving && moving !== group) moveGroup(moving, group.id);
      },
    });
    return body;
  };

  // Pinned first, then your groups, then folders: three kinds of row that
  // used to sit in one undifferentiated list, so a group and a folder looked
  // the same.
  const pinned = list.filter(isPinned).sort(byRecent);
  if (pinned.length && !flat) {
    sectionHeader('Pinned');
    for (const session of pinned) renderSessionNode(session, dom.sessionList, { nest: false });
  }
  const roots = childGroups(null);
  if (roots.length) sectionHeader('Groups');
  for (const group of roots) groupNode(dom.sessionList, group);

  // A chat filed in a group is shown under that group — together with any
  // chats linked beneath it — so the folder rows below list only what is
  // still loose. `groupedKeys` was written for this pruning and never
  // applied, so every grouped chat appeared twice in this view: once under
  // its group and again under its folder. The link chain has to be walked
  // too, or a chat whose parent is grouped shows under the group nested and
  // under its folder as a root.
  const claimed = (key) => {
    const seen = new Set();
    for (let at = key; at && !seen.has(at); at = state.parentByChild.get(at)) {
      if (grouped.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  const loose = list.filter((session) => !claimed(sessionKey(session)) && !(pinned.length && !flat && isPinned(session)));

  // Folders by latest activity: the one you worked in today comes first, not
  // whichever name sorts first.
  const folders = projectRows(loose).sort((a, b) => (latestOf(b.sessions) || 0) - (latestOf(a.sessions) || 0));
  if (folders.length) sectionHeader('Folders');
  for (const project of folders) {
    treeRow(dom.sessionList, {
      label: project.name,
      suffix: project.suffix,
      count: project.sessions.length,
      when: latestOf(project.sessions),
      openKey: `p:${project.id}`,
      title: project.id === '(no folder)' ? null : tilde(project.id),
      onMenu: () => projectMenuItems(project),
      renderBody: (into) => {
        const roots = flat ? project.sessions : rootsWithin(project.sessions);
        const within = new Set(project.sessions.map(sessionKey));
        renderLimited(into, roots.sort(byRecent), (session, target) =>
          renderSessionNode(session, target, { showProject: false, nest: !flat, within }),
        );
      },
    });
  }

  if (state.showArchived && state.archived.size) {
    const { wrap } = treeRow(dom.sessionList, {
      label: 'Archived',
      count: state.archived.size,
      openKey: 'archived',
      renderBody: (into) => {
        const archived = state.sessions.filter((s) => state.archived.has(sessionKey(s)));
        for (const session of archived.sort(byRecent)) renderSessionNode(session, into, { nest: false });
      },
    });
    wrap.classList.add('archived');
  }

  if (!state.groups.length && !list.length) {
    const hint = node('div', 'group-empty standalone');
    hint.textContent = 'Nothing yet.';
    dom.sessionList.appendChild(hint);
  }
}

/* --------------------------- search in chats --------------------------- */

/**
 * S3. Step one reads the listed chats for the words, in the main process: no
 * model, no tokens, nothing loaded into the open chat. Step two is optional:
 * a Haiku sub-agent reads only the snippets and picks the chats that answer
 * the question, for when the words alone match too much.
 */
async function searchInsideChats(term) {
  state.textSearch = { term, loading: true, hits: [], picks: null };
  renderSessions();
  const result = await bridge.searchChats({ term });
  if (!state.textSearch || state.textSearch.term !== term) return;
  state.textSearch = { term, loading: false, hits: result.ok ? result.hits : [], picks: null, error: result.ok ? null : result.error };
  renderSessions();
}

async function rankTextSearch() {
  const ts = state.textSearch;
  if (!ts?.hits.length) return;
  ts.ranking = true;
  renderSessions();
  const candidates = ts.hits.slice(0, 30).map((h) => ({ title: h.title, snippets: h.snippets }));
  const result = await bridge.rankSearch({ profileId: state.profileId, question: ts.term, candidates });
  if (state.textSearch !== ts) return;
  ts.ranking = false;
  if (result.ok) {
    ts.picks = result.picks;
    recordSpend(result.costUsd, null, { kind: 'search' });
    renderSpend();
  } else {
    ts.error = result.error;
  }
  renderSessions();
}

function renderTextSearch() {
  const ts = state.textSearch;
  const head = node('div', 'search-head');
  const label = node('span');
  label.textContent = ts.loading
    ? `Searching inside chats for "${ts.term}"…`
    : `${ts.hits.length} chat${ts.hits.length === 1 ? '' : 's'} mention "${ts.term}"`;
  head.appendChild(label);
  if (!ts.loading && ts.hits.length > 1 && !ts.picks) {
    const ask = node('button', 'link-btn');
    ask.textContent = ts.ranking ? 'Asking Haiku…' : 'Ask Haiku which fits';
    ask.title = 'A Haiku sub-agent reads only these snippets and picks the best matches. About a cent.';
    ask.disabled = Boolean(ts.ranking);
    ask.addEventListener('click', rankTextSearch);
    head.appendChild(ask);
  }
  dom.sessionList.appendChild(head);
  if (ts.error) {
    const err = node('div', 'group-empty');
    err.textContent = ts.error;
    dom.sessionList.appendChild(err);
  }

  const ordered = ts.picks
    ? [...ts.picks.map((p) => ({ hit: ts.hits[p.index], why: p.why })), ...ts.hits.filter((_, i) => !ts.picks.some((p) => p.index === i)).map((hit) => ({ hit }))]
    : ts.hits.map((hit) => ({ hit }));
  for (const { hit, why } of ordered) {
    const session = state.sessionsByKey.get(`${hit.profileId}:${hit.sessionId}`);
    const row = node('button', 'search-hit');
    const title = node('span', 'session-title');
    title.textContent = hit.title;
    const meta = node('span', 'search-count');
    meta.textContent = `${hit.count}×`;
    const top = node('span', 'search-top');
    top.append(title, meta);
    row.appendChild(top);
    if (why) {
      const reason = node('span', 'search-why');
      reason.textContent = why;
      row.appendChild(reason);
    }
    for (const snip of hit.snippets) {
      const line = node('span', 'search-snippet');
      line.textContent = snip;
      row.appendChild(line);
    }
    if (session) row.addEventListener('click', () => openSession(session));
    else row.disabled = true;
    dom.sessionList.appendChild(row);
  }
}

function renderSessions() {
  if (state.textSearch && state.textSearch.term === state.filter.trim()) {
    dom.sessionList.innerHTML = '';
    renderTextSearch();
    return;
  }
  closeMenu();
  const term = state.filter.trim().toLowerCase();
  const list = state.sessions.filter(
    (s) =>
      !isArchived(s) &&
      (!term || s.title.toLowerCase().includes(term) || (s.cwd || '').toLowerCase().includes(term)),
  );
  // While searching, show every match in one flat list: a hit whose parent did
  // not match would otherwise be hidden inside a collapsed branch.
  const flat = Boolean(term);

  // The list now re-renders on its own when history changes on disk, so hold
  // the scroll position: otherwise reading an old chat throws you to the top
  // whenever anything writes a transcript.
  const scrollWas = dom.sessionList.scrollTop;
  state.shownThisPass = new Set();
  dom.sessionList.innerHTML = '';
  if (!flat) renderBackgroundChats();
  if (!flat && state.showArchived) renderCompressed();
  dom.sessionList.classList.toggle('browsing', state.sidebarMode === 'group');
  // Searching inside a drilled-in level would hide matches elsewhere, so a
  // search always lands back on a flat result list.
  if (state.sidebarMode === 'group' && !flat) renderGroupsTree(list, { flat });
  else if (state.sidebarMode === 'project') renderSessionsByProject(list, { flat });
  else renderSessionsByDate(list, { flat });

  const counts = [`${list.length} chat${list.length === 1 ? '' : 's'}`];
  if (state.archived.size) counts.push(`${state.archived.size} archived`);
  if (state.sidebarMode === 'group' && !flat) {
    const roots = childGroups(null).length;
    if (roots) counts.push(`${roots} group${roots === 1 ? '' : 's'}`);
  } else if (state.parentByChild.size && !flat) {
    counts.push(`${state.parentByChild.size} linked`);
  }
  dom.sessionCount.textContent = counts.join(' · ');
  renderTidyLink();

  for (const button of dom.sidebarModes.querySelectorAll('button')) {
    button.classList.toggle('active', button.dataset.mode === state.sidebarMode);
  }
  dom.sessionList.scrollTop = scrollWas;
}

let refreshInFlight = false;
let refreshQueued = false;

async function refreshSessions() {
  // Disk events arrive in bursts. Running passes concurrently would double the
  // work and let a slower one overwrite a newer result, so a second request
  // waits and runs once at the end.
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  refreshInFlight = true;
  try {
    const result = await bridge.listSessions({ limit: 300 });
    if (!result.ok) return showBanner(result.error, result.remedy);
    // Most refreshes find nothing new. Rebuilding the list anyway is what made
    // it flicker and drop hover state, so only redraw when a row changed.
    const sig = result.sessions.map((s) => `${sessionKey(s)}|${s.lastModified}|${s.title}|${s.legs || 1}`).join('\n');
    state.sessions = result.sessions;
    state.sessionsByKey = new Map(state.sessions.map((s) => [sessionKey(s), s]));
    if (sig !== state.sidebarSig) {
      state.sidebarSig = sig;
      renderSessions();
    }
    // The hierarchy needs a transcript scan, so it lands a moment later.
    refreshSessionTree();
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      refreshSessions();
    }
  }
}

/** Load parent/child links and live status, then re-nest the sidebar. */
async function refreshSessionTree() {
  const result = await bridge.getSessionTree();
  if (!result.ok) return;
  // Same links and live states as last time: nothing to redraw.
  const treeSig = JSON.stringify(result.tree) + state.sidebarSig;
  if (treeSig === state.treeSig) return;
  state.treeSig = treeSig;

  state.childrenByParent = new Map();
  state.parentByChild = new Map();
  state.liveStatus = new Map();

  for (const live of result.tree.liveStatus) {
    if (live.status) state.liveStatus.set(`${live.profileId}:${live.sessionId}`, live.status);
  }
  for (const pair of result.tree.childToParent) {
    state.parentByChild.set(`${pair.profileId}:${pair.child}`, `${pair.profileId}:${pair.parent}`);
  }
  // Keep only children we have a session row for, and only where the child
  // agrees this is its parent (hierarchy() already broke ties and cycles).
  for (const parent of result.tree.parents) {
    const key = `${parent.profileId}:${parent.sessionId}`;
    const kids = parent.children
      .map((c) => `${parent.profileId}:${c.sessionId}`)
      .filter((k) => state.sessionsByKey.has(k) && state.parentByChild.get(k) === key);
    if (kids.length) state.childrenByParent.set(key, kids);
  }
  // Branches made by fork, rewind or edit sit under the chat they came from.
  for (const [child, parent] of Object.entries(state.forks)) {
    if (!state.sessionsByKey.has(child) || !state.sessionsByKey.has(parent) || state.parentByChild.has(child)) continue;
    state.parentByChild.set(child, parent);
    state.childrenByParent.set(parent, [...(state.childrenByParent.get(parent) || []), child]);
  }
  renderSessions();
}


const ARTIFACT_TOOLS = ['Artifact', 'ArtifactComments', 'ArtifactData'];

/**
 * "Generate artifact": the Artifact tools are off in every chat by default
 * (their definitions alone are 12k+ tokens a request). This turns them on for
 * this chat only, restarting its Claude Code process once so they load, then
 * asks Claude to make the page. The chat keeps them from then on.
 */
async function generateArtifact(session) {
  const key = `${session.profileId}:${session.sessionId}`;
  const what = await askName('Generate artifact', 'A shareable page that summarises this chat', 'Generate');
  if (!what) return;
  const current = state.conversationId && `${state.activeProfileId || state.profileId}:${state.activeSessionId}` === key;
  if (current && state.busy) return addNotice('Wait for the current reply to finish, then try again.');
  if (!current) await openSession(session);
  const had = state.chatTools[key] || [];
  if (!ARTIFACT_TOOLS.every((t) => had.includes(t))) {
    state.chatTools[key] = [...new Set([...had, ...ARTIFACT_TOOLS])];
    bridge.setPrefs({ chatTools: state.chatTools });
    if (state.conversationId) {
      await bridge.disposeConversation({ conversationId: state.conversationId });
      state.conversationId = null;
      state.pendingResume = session.sessionId;
    }
    addNotice('Artifact tools turned on for this chat. Its next request writes the cache once.');
  }
  dom.input.value = `Create a claude.ai artifact: ${what}. Use the Artifact tool, then give me its link.`;
  await send();
}
