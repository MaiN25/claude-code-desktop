'use strict';
/*
 * Pure tree logic for user-made groups. No DOM, so it is testable under node:
 * every function takes the groups array rather than reading renderer state.
 *
 * A group is { id, name, parentId: string|null, sessions: [sessionKey] }.
 * A session belongs to at most one group; a group has at most one parent.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Groups = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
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
  function groupPath(groups, group, separator = ' / ') {
    const names = [];
    let node = group;
    for (let hops = 0; node && hops < MAX_DEPTH; hops++) {
      names.unshift(node.name);
      node = byId(groups, node.parentId);
    }
    return names.join(separator);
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

  return { byId, childGroups, inSubtree, groupPath, subgroupsOf, subtreeKeys, groupTargets, normalizeGroups };
});
