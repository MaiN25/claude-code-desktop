'use strict';
/*
 * Sidebar groups: groups the person makes to file chats, and the Groups view
 * that draws them. A chat sits in at most one group; groups nest. The tree
 * logic itself is pure and lives in groups.js; this file binds it to
 * `state.groups`, saves changes, and draws the result. Groups made in Claude
 * Desktop are imported once from its own config (importDesktopGroups).
 */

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

/** Every group a chat or group could be filed into, deepest paths included. */
const groupTargets = (opts) => Groups.groupTargets(state.groups, opts);

const newGroupId = () => `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/* ------------------------------ changes ------------------------------ */

async function createGroup({ parentId = null, withKey = null } = {}) {
  const parent = parentId ? groupById(parentId) : null;
  const name = await askName(parent ? `New subgroup in "${parent.name}"` : 'New group', '', 'Create');
  if (!name) return;
  const group = {
    id: newGroupId(),
    name,
    parentId: parent ? parent.id : null,
    sessions: withKey ? [withKey] : [],
  };
  if (withKey) removeFromGroups(withKey, { save: false });
  state.groups.push(group);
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
    filed ? `${plural(filed, 'chat')} will be ungrouped` : null,
    subs.length
      ? `${plural(subs.length, 'subgroup')} will move ${parent ? `into "${parent.name}"` : 'to the top level'}`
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
    id: newGroupId(),
    name,
    parentId: null,
    sessions: keys,
  };
  for (const key of keys) removeFromGroups(key, { save: false });
  state.groups.push(group);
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

  const keyOf = new Map(state.sessions.map((session) => [session.sessionId, sessionKey(session)]));
  const { groups, added, toppedUp } = Groups.mergeDesktopGroups(state.groups, result.groups, {
    keyOf,
    seen: state.desktopGroupsSeen,
    newId: newGroupId,
  });
  state.groups = groups;

  await bridge.setPrefs({ desktopGroupsSeen: [...state.desktopGroupsSeen] });
  if (!added && !toppedUp) return;
  await saveGroups();
  renderSessions();
  if (added) {
    showResult(
      `Brought ${plural(added, 'group')} over from Claude Desktop.`,
      'They are in the Groups view.',
    );
  }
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

/* ------------------------------ the Groups view ------------------------------ */

/**
 * A group's row and, once opened, its subgroups and chats. `byKey` holds the
 * chats this pass lists; `grouped` every key filed in any group.
 */
function renderGroupNode(container, group, byKey, grouped) {
  const inGroup = [...subtreeKeys(group)].map((k) => byKey.get(k)).filter(Boolean);
  const { row } = treeRow(container, {
    label: group.name,
    count: inGroup.length || null,
    when: latestOf(inGroup),
    openKey: `g:${group.id}`,
    onMenu: () => groupMenuItems(group),
    renderBody: (into) => renderGroupBody(into, group, byKey, grouped),
  });
  dropTarget(row, {
    onSession: (key) => addToGroup(group, key),
    onGroup: (id) => {
      const moving = groupById(id);
      if (moving && moving !== group) moveGroup(moving, group.id);
    },
  });
}

function renderGroupBody(into, group, byKey, grouped) {
  for (const sub of childGroups(group.id)) renderGroupNode(into, sub, byKey, grouped);
  const members = group.sessions.map((k) => byKey.get(k)).filter(Boolean);
  // A chat linked beneath a member but filed in another group belongs
  // under that group, not nested here as well.
  const own = subtreeKeys(group);
  const elsewhere = new Set([...grouped].filter((k) => !own.has(k)));
  renderLimited(into, members.sort(byRecent), (session, target) =>
    renderSessionNode(session, target, { exclude: elsewhere }),
  );
  if (!members.length && !childGroups(group.id).length) {
    const hint = node('div', 'group-empty');
    hint.textContent = 'Drag chats here, or use a chat’s ⋯ menu.';
    into.appendChild(hint);
  }
  dropTarget(into, { onSession: (key) => addToGroup(group, key) });
}

/**
 * Chats in no group, listed flat so none can go missing from this view
 * (folders have their own). A chat filed in a group is shown under that
 * group together with any chats linked beneath it, so the link chain is
 * walked too: otherwise a chat whose parent is grouped would show under the
 * group nested and here as a root.
 */
function renderUngroupedChats(list, grouped, underGroups) {
  const parentOf = (key) => state.parentByChild.get(key);
  const loose = list.filter((session) => !Groups.isClaimed(sessionKey(session), grouped, parentOf));
  const ungrouped = rootsWithin(loose).sort(byRecent);
  if (!ungrouped.length) return;
  if (underGroups) sectionHeader('Not in a group');
  const within = new Set(loose.map(sessionKey));
  renderLimited(dom.sessionList, ungrouped, (session, target) =>
    renderSessionNode(session, target, { within }),
  );
}

/** The Archived row at the bottom, shown when the View menu asks for it. */
function renderArchivedRow() {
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

/** The Groups view: Pinned, then your groups, then chats in none, then Archived. */
function renderGroupsTree(list) {
  const byKey = new Map(list.map((s) => [sessionKey(s), s]));
  const grouped = groupedKeys();
  const unpinned = renderPinnedSection(list);

  const roots = childGroups(null);
  if (roots.length) sectionHeader('Groups');
  for (const group of roots) renderGroupNode(dom.sessionList, group, byKey, grouped);

  renderUngroupedChats(unpinned, grouped, roots.length > 0);

  if (state.showArchived && state.archived.size) renderArchivedRow();

  if (!state.groups.length && !list.length) {
    const hint = node('div', 'group-empty standalone');
    hint.textContent = 'Nothing yet.';
    dom.sessionList.appendChild(hint);
  }
}
