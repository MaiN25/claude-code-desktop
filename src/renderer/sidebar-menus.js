'use strict';
/*
 * Sidebar menus: the `⋯` (and right-click) menus of chat, folder and group
 * rows, and the actions only those menus start (summarize, rename, delete a
 * chat, Make a shareable page). The rows themselves are drawn in sidebar-rows.js;
 * keeping the menus here keeps each row's markup short.
 */

/** "Move these chats to": file every chat of a folder row into one group. */
async function moveProjectChats(project, target) {
  for (const session of project.sessions) {
    const key = sessionKey(session);
    removeFromGroups(key, { save: false });
    if (!target.sessions.includes(key)) target.sessions.push(key);
  }
  await saveGroups();
  renderSessions();
}

/** Copy a folder's full path; the result shows in the banner above the composer. */
async function copyFolderPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    showResult(`Copied ${path}`);
  } catch {
    showBanner('Could not copy the path.');
  }
}

/**
 * Start a new chat with `dir` as its working folder (same path as the folder
 * picker). The chat switch is made before any await, as in openSession;
 * newChat focuses the composer. `groupId` files the chat once it has an id.
 */
async function newChatIn(dir, { groupId = null } = {}) {
  const started = newChat({ keepFolder: true });
  state.newChatGroupId = groupId;
  let folder = null;
  if (dir && Paths.folderKey(dir) !== Paths.folderKey(state.cwd)) {
    folder = setCwd(dir);
    bridge.setPrefs({ lastCwd: dir });
  }
  await Promise.all([started, folder]);
}

/** New chat in a group: folder of its latest chat (else the current one). */
function newChatInGroup(group) {
  return newChatIn(Groups.newChatFolder(state.groups, group, state.sessionsByKey), { groupId: group.id });
}

function projectMenuItems(project) {
  const items = [
    {
      label: `New group from this folder (${project.sessions.length} chats)`,
      action: () => groupFromProject(project),
    },
    { label: 'New group…', action: () => createGroup() },
  ];
  if (project.id !== Groups.NO_FOLDER) items.unshift({ label: 'New chat in this folder', action: () => newChatIn(project.id) });
  if (project.id !== Groups.NO_FOLDER) items.push({ label: 'Copy folder path', action: () => copyFolderPath(project.id) });
  const targets = groupTargets();
  if (targets.length) {
    items.push('sep', { heading: 'Move these chats to' });
    for (const target of targets) {
      items.push({ label: groupPath(target), action: () => moveProjectChats(project, target) });
    }
  }
  return items;
}

function groupMenuItems(group) {
  const items = [
    { label: 'New chat in this group', action: () => newChatInGroup(group) },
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

/* ------------------------------ chat menu ------------------------------ */

/** The chat menu's grouping section: other groups, new group, and its own group's actions. */
function sessionGroupItems(key) {
  const current = groupOf(key);
  const items = [{ heading: 'Add to group' }];
  for (const group of groupTargets()) {
    if (group === current) continue;
    items.push({ label: groupPath(group), action: () => addToGroup(group, key) });
  }
  items.push({ label: 'New group…', action: () => createGroup({ withKey: key }) });
  if (current) {
    items.push(
      {
        label: `New subgroup in "${current.name}"…`,
        action: () => createGroup({ parentId: current.id, withKey: key }),
      },
      { label: `Remove from "${current.name}"`, action: () => ungroup(key) },
    );
  }
  return items;
}

async function summarizeChatFromMenu(session) {
  const result = await bridge.summarizeChat({ profileId: session.profileId, sessionId: session.sessionId });
  if (!result.ok) return showBanner(result.error, result.remedy);
  session.aiSummary = result.summary;
  recordSpend(result.costUsd, null, { kind: 'summary' });
  renderSpend();
  state.sidebarSig = '';
  renderSessions();
}

async function renameChatFromMenu(session) {
  const title = await askName('Rename chat', session.title, 'Rename');
  if (!title) return;
  const result = await bridge.renameSession({ profileId: session.profileId, sessionId: session.sessionId, title });
  if (!result.ok) return showBanner(result.error, result.remedy);
  session.title = title;
  renderSessions();
}

async function deleteChatFromMenu(session) {
  const ok = await askConfirm(
    'Delete this chat?',
    `"${session.title}" and its history are deleted from this computer. This cannot be undone. To keep it but hide it, use Archive chat instead.`,
    'Delete chat',
  );
  if (!ok) return;
  // A parked copy (running in the background, or kept idle) would keep its
  // CLI writing to the transcript being deleted: close it first.
  const parked = findView((v) => v.saved.activeSessionId === session.sessionId && currentProfileId(v.saved) === session.profileId);
  if (parked) {
    dropIdleView(parked);
    updateBadge();
    renderSessions();
  }
  const result = await bridge.deleteSession({ profileId: session.profileId, sessionId: session.sessionId });
  if (!result.ok) return showBanner(result.error, result.remedy);
  removeFromGroups(sessionKey(session));
  refreshSessions();
}

/** Per-chat `···` menu: grouping first, then rename and delete. */
function sessionMenuItems(session) {
  const key = sessionKey(session);
  const pinned = state.pinned.has(key);
  const archived = state.archived.has(key);
  return [
    { label: pinned ? 'Unpin' : 'Pin to top', action: () => setPinned(key, !pinned) },
    'sep',
    ...sessionGroupItems(key),
    'sep',
    { label: archived ? 'Unarchive chat' : 'Archive chat', action: () => setArchived([key], !archived) },
    { label: 'Archive and compress…', action: () => markDone([session]) },
    { label: session.aiSummary ? 'Refresh summary' : 'Summarize chat', action: () => summarizeChatFromMenu(session) },
    { label: 'Make a shareable page…', action: () => generateArtifact(session) },
    { label: 'Rename chat…', action: () => renameChatFromMenu(session) },
    { label: 'Delete chat…', danger: true, action: () => deleteChatFromMenu(session) },
  ];
}

/* ------------------------------ Make a shareable page ------------------------------ */

const ARTIFACT_TOOLS = ['Artifact', 'ArtifactComments', 'ArtifactData'];

/**
 * "Make a shareable page": the Artifact tools are off in every chat by default
 * (their definitions alone are 12k+ tokens a request). This turns them on for
 * this chat only, restarting its Claude Code process once so they load, then
 * asks Claude to make the page. The chat keeps them from then on.
 */
async function generateArtifact(session) {
  const key = sessionKey(session);
  const what = await askName('Make a shareable page', 'A shareable page that summarises this chat', 'Generate');
  if (!what) return;
  const current = state.conversationId && chatKey() === key;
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
