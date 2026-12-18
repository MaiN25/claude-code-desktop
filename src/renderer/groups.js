'use strict';
/*
 * Pure tree logic for user-made groups. No DOM, so it is testable under node:
 * every function takes the groups array rather than reading renderer state.
 *
 * A group is { id, name, parentId: string|null, sessions: [sessionKey] }.
 * A session belongs to at most one group; a group has at most one parent.
 */
(function (root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('./paths') : root.Paths);
  if (node) module.exports = api;
  else root.Groups = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Paths) {
  /** Guards against a pathological prefs file sending any walk into a spin. */
  const MAX_DEPTH = 64;

  const byId = (groups, id) => groups.find((g) => g.id === id) || null;

  /** Direct subgroups of `parentId` (null for the top level), in creation order. */
  const childGroups = (groups, parentId = null) =>
    groups.filter((g) => (g.parentId || null) === (parentId || null));

  /** True when `maybe` is `group` itself or sits anywhere beneath it. */
  function inSubtree(groups, maybe, group) {
    if (!maybe || !group) return false;
    let node = maybe;
    for (let hops = 0; node && hops < MAX_DEPTH; hops++) {
      if (node.id === group.id) return true;
      node = byId(groups, node.parentId);
    }
    return false;
  }

  /** "Payouts / Reviews": the group named unambiguously by its ancestry. */
  function groupPath(groups, group) {
    const names = [];
    let node = group;
    for (let hops = 0; node && hops < MAX_DEPTH; hops++) {
      names.unshift(node.name);
      node = byId(groups, node.parentId);
    }
    return names.join(' / ');
  }

  const subgroupsOf = (groups, group) => groups.filter((g) => g !== group && inSubtree(groups, g, group));

  /** Session keys filed into a group or anywhere beneath it. */
  function subtreeKeys(groups, group) {
    const keys = new Set(group.sessions);
    for (const sub of subgroupsOf(groups, group)) for (const key of sub.sessions) keys.add(key);
    return keys;
  }

  /**
   * Groups in depth-first display order, which is also the order a "move into"
   * or "add to" menu should list them. `exclude` drops a group and its subtree,
   * since nothing may be filed into its own descendant.
   */
  function groupTargets(groups, { exclude = null } = {}) {
    const out = [];
    const walk = (parentId, depth) => {
      if (depth > MAX_DEPTH) return;
      for (const group of childGroups(groups, parentId)) {
        if (exclude && inSubtree(groups, group, exclude)) continue;
        out.push(group);
        walk(group.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }

  /**
   * Make an arbitrary stored list safe to render: keep only well-formed groups,
   * drop a parentId that points nowhere, de-duplicate ids, ensure a session is
   * claimed by one group only, and cut any parent cycle. Without the last one a
   * hand-edited prefs file would hang the recursive render.
   */
  function normalizeGroups(groups) {
    if (!Array.isArray(groups)) return [];
    const seenIds = new Set();
    const out = [];
    for (const group of groups) {
      if (!group || typeof group.id !== 'string' || !group.id) continue;
      if (typeof group.name !== 'string' || !group.name.trim()) continue;
      if (seenIds.has(group.id)) continue;
      seenIds.add(group.id);
      out.push({
        id: group.id,
        name: group.name,
        parentId: typeof group.parentId === 'string' && group.parentId ? group.parentId : null,
        sessions: Array.isArray(group.sessions) ? group.sessions.filter((k) => typeof k === 'string' && k) : [],
        // The Claude Desktop groups this one mirrors. Dropping these on load
        // meant an imported group was never topped up after a restart.
        ...(typeof group.fromDesktop === 'string' && group.fromDesktop ? { fromDesktop: group.fromDesktop } : {}),
        ...(Array.isArray(group.desktopIds)
          ? { desktopIds: group.desktopIds.filter((id) => typeof id === 'string' && id) }
          : {}),
      });
    }

    const index = new Map(out.map((g) => [g.id, g]));
    for (const group of out) {
      if (group.parentId === group.id) group.parentId = null;
      if (group.parentId && !index.has(group.parentId)) group.parentId = null;
      // Walk to the root; if we meet ourselves, this parent link closes a cycle.
      const seen = new Set([group.id]);
      for (let p = index.get(group.parentId); p; p = index.get(p.parentId)) {
        if (seen.has(p.id)) {
          group.parentId = null;
          break;
        }
        seen.add(p.id);
      }
    }

    // One group per session: the first group listed keeps it.
    const claimed = new Set();
    for (const group of out) {
      group.sessions = group.sessions.filter((key) => {
        if (claimed.has(key)) return false;
        claimed.add(key);
        return true;
      });
    }
    return out;
  }

  /** The folder row for chats with no working folder. */
  const NO_FOLDER = '(no folder)';

  /**
   * Chats as folder rows, one per project (a worktree counts as its project):
   * `{ kind, id: root, key, name, suffix, sessions }`: `key` compares folders
   * (Paths.folderKey), `id` is a real path to show and open. Two folders with one name
   * get their parent as `suffix` ("server · GF4"). Sorted by name in plain
   * code-unit order on the lowercased name, so ".claude" leads the letters
   * rather than being collated as "claude"; the catch-all sinks.
   */
  function projectRows(sessions) {
    // One row per folderKey (C:\proj, c:\proj and C:/proj are one folder). The row's
    // `id` is a real path for display, copy and new chat: the most recent chat's root, the first seen on a tie.
    const byRoot = new Map();
    for (const session of sessions) {
      const root = Paths.projectRootOf(session.cwd) || NO_FOLDER;
      const key = root === NO_FOLDER ? root : Paths.folderKey(root);
      let row = byRoot.get(key);
      if (!row) byRoot.set(key, (row = { root, newest: session.lastModified || 0, items: [] }));
      else if ((session.lastModified || 0) > row.newest) Object.assign(row, { root, newest: session.lastModified });
      row.items.push(session);
    }
    const base = (root) => (root === NO_FOLDER ? root : Paths.baseName(root) || root);
    const counts = new Map();
    for (const { root } of byRoot.values()) counts.set(base(root), (counts.get(base(root)) || 0) + 1);

    return [...byRoot.entries()]
      .map(([key, { root, items }]) => {
        const name = base(root);
        const parent = Paths.pathParts(root).slice(-2, -1)[0];
        return { kind: 'project', id: root, key, name, suffix: counts.get(name) > 1 && parent ? parent : null, sessions: items };
      })
      .sort((a, b) => {
        if (a.id === NO_FOLDER) return 1;
        if (b.id === NO_FOLDER) return -1;
        const x = a.name.toLowerCase();
        const y = b.name.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
      });
  }

  /**
   * True when a chat, or any chat up its chain of parents, is filed in a
   * group (`grouped`, a Set of keys); `parentOf(key)` gives a parent key.
   * A loop in the links ends the walk rather than spinning.
   */
  function isClaimed(key, grouped, parentOf) {
    const seen = new Set();
    for (let at = key; at && !seen.has(at); at = parentOf(at)) {
      if (grouped.has(at)) return true;
      seen.add(at);
    }
    return false;
  }

  const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
  /** Every Claude Desktop group a group of ours mirrors. */
  const desktopIdsOf = (g) => [...new Set([...(g.desktopIds || []), ...(g.fromDesktop ? [g.fromDesktop] : [])])];

  /**
   * Fold the groups made in Claude Desktop (`incoming`: `{ id, name,
   * sessionIds }`) into ours. Purely additive: a chat already in a group is
   * left where it is. `keyOf` maps a Desktop session id to our session key
   * (only chats this app can see); `seen` is the Set of Desktop ids met
   * before, updated in place, so a group deleted here is not recreated.
   * Group objects are changed in place; returns the new list and counts.
   */
  function mergeDesktopGroups(groups, incoming, { keyOf, seen, newId }) {
    // A Desktop group with the same name as one made here is the same group.
    // Claude Desktop can itself hold two groups with one name (one per
    // workspace), so every same-named group at the same level becomes one,
    // fed by all of its Desktop sources. A group made here is the one kept.
    let merged = 0;
    for (const group of [...groups]) {
      if (!groups.includes(group)) continue;
      const twins = groups.filter((g) => (g.parentId || null) === (group.parentId || null) && sameName(g.name, group.name));
      if (twins.length < 2) continue;
      const keep = twins.find((g) => !g.fromDesktop) || twins[0];
      const ids = new Set(desktopIdsOf(keep));
      for (const twin of twins) {
        if (twin === keep) continue;
        for (const key of twin.sessions) if (!keep.sessions.includes(key)) keep.sessions.push(key);
        for (const child of groups) if (child.parentId === twin.id) child.parentId = keep.id;
        for (const id of desktopIdsOf(twin)) ids.add(id);
        groups = groups.filter((g) => g !== twin);
        merged += 1;
      }
      keep.desktopIds = [...ids];
      keep.fromDesktop = keep.desktopIds[0] || null;
    }

    const taken = new Set(groups.flatMap((g) => g.sessions));
    let added = 0;
    let toppedUp = merged;
    for (const desktop of incoming) {
      // Only chats this app can currently see can be placed, and the listing
      // is capped, so a member can be missing on one launch and present on
      // the next. An imported group is therefore topped up, not finished.
      const keys = desktop.sessionIds.map((id) => keyOf.get(id)).filter((key) => key && !taken.has(key));
      let mine = groups.find((g) => desktopIdsOf(g).includes(desktop.id));
      if (!mine) {
        mine = groups.find((g) => !g.parentId && sameName(g.name, desktop.name)) || null;
        if (mine) {
          mine.desktopIds = [...desktopIdsOf(mine), desktop.id];
          mine.fromDesktop = mine.desktopIds[0];
          seen.add(desktop.id);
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
      if (seen.has(desktop.id)) continue;
      seen.add(desktop.id);
      if (!keys.length) continue;
      groups = [...groups, { id: newId(), name: desktop.name, parentId: null, sessions: keys, fromDesktop: desktop.id }];
      for (const key of keys) taken.add(key);
      added += 1;
    }
    return { groups, added, toppedUp };
  }

  /** The working folder for a new chat in a group: its most recent chat's (subgroups included), as its project root, else null. */
  function newChatFolder(groups, group, byKey) {
    let best = null;
    for (const key of subtreeKeys(groups, group)) {
      const s = byKey.get(key);
      if (s && s.cwd && (!best || s.lastModified > best.lastModified)) best = s;
    }
    return best ? Paths.projectRootOf(best.cwd) || best.cwd : null;
  }

  return { newChatFolder, byId, childGroups, inSubtree, groupPath, subtreeKeys, groupTargets, normalizeGroups, NO_FOLDER, projectRows, isClaimed, mergeDesktopGroups };
});
