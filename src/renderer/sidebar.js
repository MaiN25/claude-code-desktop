'use strict';
/*
 * Sidebar: the chat list. Loads the list and its parent/child links, draws it
 * in the chosen mode (Recent by day, by folder, or by group), and shows search
 * results. The pieces it draws with live in the files loaded right after it:
 * sidebar-rows.js (rows and open-in-place tree rows), sidebar-groups.js (groups
 * and the Groups view), sidebar-menus.js (row menus), sidebar-tidy.js
 * (archive and Tidy up) and sidebar-resize.js (pane widths).
 */

/** Child sessions of a session, in the order the parent started them. */
function childrenOf(session, exclude, within) {
  const keys = state.childrenByParent.get(sessionKey(session));
  if (!keys) return [];
  return keys
    .filter((k) => (!exclude || !exclude.has(k)) && (!within || within.has(k)))
    .map((k) => state.sessionsByKey.get(k))
    .filter(Boolean);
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

/** Pinned chats in their own section, above every view. Returns the rest of `list`. */
function renderPinnedSection(list) {
  const pinned = list.filter(isPinned).sort(byRecent);
  if (pinned.length) {
    sectionHeader('Pinned');
    for (const session of pinned) renderSessionNode(session, dom.sessionList, { nest: false });
  }
  return list.filter((s) => !isPinned(s));
}

/**
 * The Recent view: Pinned first, then every chat by day. Groups and folders
 * have their own views, so they are not drawn here as well. `flat` (a search)
 * drops Pinned and nesting so every match shows.
 */
function renderSessionsByDate(list, { flat = false } = {}) {
  const rows = flat ? list : rootsWithin(renderPinnedSection(list));
  let day = null;
  for (const session of rows) {
    const label = dayGroup(session.lastModified);
    if (label !== day) {
      day = label;
      sectionHeader(label);
    }
    renderSessionNode(session, dom.sessionList, { nest: !flat });
  }
}

/** The folders view: Pinned, then one row per folder, opening in place like a group. */
function renderSessionsByProject(list) {
  for (const project of foldersByLatest(renderPinnedSection(list))) {
    treeRow(dom.sessionList, {
      label: project.name,
      suffix: project.suffix,
      count: project.sessions.length,
      when: latestOf(project.sessions),
      openKey: `p:${project.key}`,
      title: project.id === Groups.NO_FOLDER ? null : tilde(project.id),
      onMenu: () => projectMenuItems(project),
      renderBody: (into) => {
        const within = new Set(project.sessions.map(sessionKey));
        renderLimited(into, rootsWithin(project.sessions).sort(byRecent), (session, target) =>
          renderSessionNode(session, target, { showProject: false, within }),
        );
      },
    });
  }
}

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

/** Haiku's picks first, each with its reason, then the other hits in their order. */
function orderedSearchHits(ts) {
  if (!ts.picks) return ts.hits.map((hit) => ({ hit }));
  const picked = ts.picks.map((p) => ({ hit: ts.hits[p.index], why: p.why }));
  const others = ts.hits.filter((_, i) => !ts.picks.some((p) => p.index === i)).map((hit) => ({ hit }));
  return [...picked, ...others];
}

/** One search result: title, mention count, Haiku's reason if any, snippets. */
function searchHitRow(hit, why) {
  const session = state.sessionsByKey.get(sessionKey(hit));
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
  return row;
}

function renderTextSearch() {
  const ts = state.textSearch;
  const head = node('div', 'search-head');
  const label = node('span');
  label.textContent = ts.loading
    ? `Searching inside chats for "${ts.term}"…`
    : `${plural(ts.hits.length, 'chat')} mention "${ts.term}"`;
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
  for (const { hit, why } of orderedSearchHits(ts)) dom.sessionList.appendChild(searchHitRow(hit, why));
}

/* ------------------------------ the list ------------------------------ */

/** The footer says "N chats"; what else is in the list is in its tooltip. */
function renderSessionCount(list) {
  const breakdown = [];
  if (state.archived.size) breakdown.push(`${state.archived.size} archived`);
  if (state.parentByChild.size) breakdown.push(branchesLabel(state.parentByChild.size));
  const groupRoots = childGroups(null).length;
  if (groupRoots) breakdown.push(plural(groupRoots, 'group'));
  dom.sessionCount.textContent = plural(list.length, 'chat');
  dom.sessionCount.title = breakdown.length ? `${plural(list.length, 'chat')} shown. Also: ${breakdown.join(', ')}.` : '';
}

/**
 * The listing plus a row for each live chat (open or parked) the listing does
 * not have yet. Derived on every draw, so nothing is left to clean up.
 */
function withLiveChats() {
  const live = [];
  const add = (holder, conversationId) => {
    if (conversationId && holder.firstSent) {
      live.push({
        profileId: currentProfileId(holder),
        conversationId,
        sessionId: holder.activeSessionId,
        text: holder.firstSent.text,
        at: holder.firstSent.at,
        cwd: holder.cwd,
      });
    }
  };
  add(state, state.conversationId);
  for (const view of state.views.values()) add(view.saved, view.saved.conversationId);
  return PendingChats.withLiveChats(state.sessions, live);
}

function renderSessions() {
  if (state.textSearch && state.textSearch.term === state.filter.trim()) {
    dom.sessionList.innerHTML = '';
    renderTextSearch();
    resetListStops(dom.sessionList);
    return;
  }
  closeMenu();
  const term = state.filter.trim().toLowerCase();
  const list = withLiveChats().filter(
    (s) =>
      !isArchived(s) &&
      (!term || s.title.toLowerCase().includes(term) || (s.cwd || '').toLowerCase().includes(term)),
  );
  // While searching, show every match in one flat list: a hit whose parent did
  // not match would otherwise be hidden inside a collapsed branch, and a closed
  // folder or group would hide matches.
  const flat = Boolean(term);

  // The list now re-renders on its own when history changes on disk, so hold
  // the scroll position: otherwise reading an old chat throws you to the top
  // whenever anything writes a transcript.
  const scrollWas = dom.sessionList.scrollTop;
  state.shownThisPass = new Set();
  dom.sessionList.innerHTML = '';
  if (!flat) renderBackgroundChats();
  if (!flat && state.showArchived) renderCompressed();
  setupSidebarChrome();
  dom.sessionList.classList.toggle('browsing', state.sidebarMode === 'group' || state.sidebarMode === 'project');
  if (!flat && state.sidebarMode === 'group') renderGroupsTree(list);
  else if (!flat && state.sidebarMode === 'project') renderSessionsByProject(list);
  else renderSessionsByDate(list, { flat });

  renderSessionCount(list);
  renderTidyLink();

  for (const button of dom.sidebarModes.querySelectorAll('button')) {
    button.classList.toggle('active', button.dataset.mode === state.sidebarMode);
  }
  dom.sessionList.scrollTop = scrollWas;
  resetListStops(dom.sessionList);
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
    const sig = result.sessions.map((s) => `${sessionKey(s)}|${s.lastModified}|${s.title}|${s.legs || 1}|${s.archivedInCli ? 1 : 0}`).join('\n');
    state.sessions = result.sessions;
    state.sessionsByKey = new Map(state.sessions.map((s) => [sessionKey(s), s]));
    syncArchivedFromListing();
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
    if (live.status) state.liveStatus.set(sessionKey(live), live.status);
  }
  for (const pair of result.tree.childToParent) {
    state.parentByChild.set(sessionKey(pair.profileId, pair.child), sessionKey(pair.profileId, pair.parent));
  }
  // Keep only children we have a session row for, and only where the child
  // agrees this is its parent (hierarchy() already broke ties and cycles).
  for (const parent of result.tree.parents) {
    const key = sessionKey(parent);
    const kids = parent.children
      .map((c) => sessionKey(parent.profileId, c.sessionId))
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
