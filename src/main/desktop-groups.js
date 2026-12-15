'use strict';
/**
 * Groups made in Claude Desktop.
 *
 * Desktop keeps them in its own config file, not in the session store and not
 * anywhere the agent SDK can see:
 *
 *   preferences.epitaxyPrefs['dframe-group-scopes']['<account>/<workspace>'] = {
 *     groups:      [{ id: 'cg-…', name: 'GF3 Security Fixes', mode: 'code' }],
 *     assignments: { 'code:local_<uuid>': 'cg-…' },
 *     order:       { 'cg-…': ['code:local_<uuid>', …] },
 *   }
 *
 * The keys are store *record* names (`local_<uuid>.json`), not CLI session
 * ids; `chats.readChats` has read every record, so it names the
 * `cliSessionId` each belongs to. A member may
 * also be an older leg of a chat that has since compacted, and the sidebar
 * shows only the live leg, so every id is followed to the head of its chain.
 */

const fs = require('fs');
const path = require('path');

const chats = require('./chats');
const { readJson } = require('./json-file');

const GROUP_SCOPES = 'dframe-group-scopes';

/** `<support>/<Claude…>/claude_desktop_config.json` for every store found. */
function configFiles() {
  return chats
    .storeDirs()
    .map((store) => path.join(path.dirname(store), 'claude_desktop_config.json'))
    .filter((file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

/** `code:local_<uuid>` → the CLI session id that record belongs to, from `records` (file -> id). */
function sessionIdOf(records, storeDir, scope, memberKey) {
  const record = String(memberKey).replace(/^[a-z]+:/, '');
  if (!/^[\w.-]+$/.test(record)) return null; // never let a key walk the tree
  const [account, workspace] = String(scope).split('/');
  if (!account || !workspace) return null;
  return records.get(path.join(storeDir, account, workspace, `${record}.json`)) || null;
}

const storeOf = (configFile) => path.join(path.dirname(configFile), 'claude-code-sessions');

/**
 * Every Desktop group, with the CLI session ids it holds.
 *
 * `legOf` collapses older legs onto the chat that superseded them, so a group
 * whose member has compacted still points at the row in the sidebar.
 */
function readDesktopGroups({ configs = null, legOf = null } = {}) {
  // Config files given (tests) come with stores of their own, read now.
  const read = configs ? chats.readChats({ stores: configs.map(storeOf) }) : chats.readChats();
  const links = legOf || read.legOf;
  const out = [];

  for (const file of configs || configFiles()) {
    const config = readJson(file);
    const prefs = config && config.preferences && config.preferences.epitaxyPrefs;
    const scopes = prefs && prefs[GROUP_SCOPES];
    if (!scopes || typeof scopes !== 'object') continue;
    const storeDir = storeOf(file);

    for (const [scope, payload] of Object.entries(scopes)) {
      if (!payload || typeof payload !== 'object') continue;
      const groups = Array.isArray(payload.groups) ? payload.groups : [];
      const assignments = payload.assignments && typeof payload.assignments === 'object'
        ? payload.assignments
        : {};
      const order = payload.order && typeof payload.order === 'object' ? payload.order : {};

      for (const group of groups) {
        if (!group || typeof group.id !== 'string' || typeof group.name !== 'string') continue;
        // `order` is the arrangement the person made; `assignments` is the
        // truth about membership. Keep the order and add anything missing.
        const ordered = Array.isArray(order[group.id]) ? order[group.id] : [];
        const assigned = Object.keys(assignments).filter((k) => assignments[k] === group.id);
        const members = [...ordered, ...assigned.filter((k) => !ordered.includes(k))];

        const sessionIds = [];
        for (const member of members) {
          if (assignments[member] && assignments[member] !== group.id) continue;
          const id = sessionIdOf(read.records, storeDir, scope, member);
          if (!id) continue;
          const head = chats.chainId(id, links);
          if (!sessionIds.includes(head)) sessionIds.push(head);
        }
        out.push({ id: group.id, name: group.name, mode: group.mode || null, sessionIds });
      }
    }
  }
  return out;
}

module.exports = { readDesktopGroups, configFiles };
