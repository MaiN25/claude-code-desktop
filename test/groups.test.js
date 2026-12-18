'use strict';
const test = require('node:test');
const assert = require('node:assert');

const G = require('../src/renderer/groups');

const g = (id, name, parentId = null, sessions = []) => ({ id, name, parentId, sessions });

test('childGroups splits roots from subgroups', () => {
  const groups = [g('a', 'A'), g('b', 'B', 'a'), g('c', 'C', 'a'), g('d', 'D')];
  assert.deepStrictEqual(
    G.childGroups(groups, null).map((x) => x.id),
    ['a', 'd'],
  );
  assert.deepStrictEqual(
    G.childGroups(groups, 'a').map((x) => x.id),
    ['b', 'c'],
  );
  assert.deepStrictEqual(G.childGroups(groups, 'b'), []);
});

test('groupPath names a group by its ancestry', () => {
  const groups = [g('a', 'Payouts'), g('b', 'Reviews', 'a'), g('c', 'PR 9', 'b')];
  assert.strictEqual(G.groupPath(groups, groups[2]), 'Payouts / Reviews / PR 9');
  assert.strictEqual(G.groupPath(groups, groups[0]), 'Payouts');
});

test('inSubtree covers the group itself and any depth below', () => {
  const groups = [g('a', 'A'), g('b', 'B', 'a'), g('c', 'C', 'b'), g('d', 'D')];
  const [a, , c, d] = groups;
  assert.ok(G.inSubtree(groups, a, a), 'a group contains itself');
  assert.ok(G.inSubtree(groups, c, a), 'a grandchild is inside');
  assert.ok(!G.inSubtree(groups, a, c), 'and not the other way round');
  assert.ok(!G.inSubtree(groups, d, a));
});

test('subtreeKeys gathers chats from the whole branch', () => {
  const groups = [g('a', 'A', null, ['s1']), g('b', 'B', 'a', ['s2']), g('c', 'C', 'b', ['s3']), g('d', 'D', null, ['s4'])];
  assert.deepStrictEqual([...G.subtreeKeys(groups, groups[0])].sort(), ['s1', 's2', 's3']);
  assert.deepStrictEqual([...G.subtreeKeys(groups, groups[2])], ['s3']);
});

test('groupTargets lists groups depth-first', () => {
  const groups = [g('a', 'A'), g('b', 'B', 'a'), g('c', 'C', 'b'), g('d', 'D')];
  assert.deepStrictEqual(
    G.groupTargets(groups).map((x) => x.id),
    ['a', 'b', 'c', 'd'],
  );
});

test('groupTargets excludes a group and its own subtree', () => {
  // Nothing may be filed into its own descendant, so those are not offered.
  const groups = [g('a', 'A'), g('b', 'B', 'a'), g('c', 'C', 'b'), g('d', 'D')];
  assert.deepStrictEqual(
    G.groupTargets(groups, { exclude: groups[0] }).map((x) => x.id),
    ['d'],
  );
});

test('normalizeGroups defaults a missing parentId to the top level', () => {
  const out = G.normalizeGroups([{ id: 'a', name: 'A', sessions: ['s1'] }]);
  assert.deepStrictEqual(out, [{ id: 'a', name: 'A', parentId: null, sessions: ['s1'] }]);
});

test('normalizeGroups drops a parentId that points nowhere', () => {
  const out = G.normalizeGroups([g('a', 'A', 'gone')]);
  assert.strictEqual(out[0].parentId, null);
});

test('normalizeGroups breaks a two-group cycle', () => {
  // Without this the recursive render would never terminate.
  const out = G.normalizeGroups([g('a', 'A', 'b'), g('b', 'B', 'a')]);
  const roots = G.childGroups(out, null);
  assert.strictEqual(roots.length, 1, 'exactly one of the pair becomes a root');
  assert.strictEqual(G.groupTargets(out).length, 2, 'both stay reachable');
});

test('normalizeGroups breaks a longer cycle and a self-parent', () => {
  const cycle = G.normalizeGroups([g('a', 'A', 'c'), g('b', 'B', 'a'), g('c', 'C', 'b')]);
  assert.strictEqual(G.groupTargets(cycle).length, 3);
  const self = G.normalizeGroups([g('a', 'A', 'a')]);
  assert.strictEqual(self[0].parentId, null);
});

test('normalizeGroups rejects malformed entries', () => {
  const out = G.normalizeGroups([
    null,
    { name: 'no id' },
    { id: 'x', name: '  ' },
    { id: 'ok', name: 'Fine', sessions: ['s1', 7, null, 's2'] },
  ]);
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].sessions, ['s1', 's2']);
});

test('normalizeGroups keeps the first of duplicate ids', () => {
  const out = G.normalizeGroups([g('a', 'First'), g('a', 'Second')]);
  assert.deepStrictEqual(out.map((x) => x.name), ['First']);
});

test('normalizeGroups leaves a session in only one group', () => {
  const out = G.normalizeGroups([g('a', 'A', null, ['s1', 's2']), g('b', 'B', null, ['s1'])]);
  assert.deepStrictEqual(out[0].sessions, ['s1', 's2']);
  assert.deepStrictEqual(out[1].sessions, []);
});

test('normalizeGroups tolerates a non-array', () => {
  assert.deepStrictEqual(G.normalizeGroups(undefined), []);
  assert.deepStrictEqual(G.normalizeGroups({}), []);
});

test('a deep chain stays walkable without hanging', () => {
  const groups = [];
  for (let i = 0; i < 200; i++) groups.push(g(`g${i}`, `G${i}`, i ? `g${i - 1}` : null, [`s${i}`]));
  const out = G.normalizeGroups(groups);
  assert.strictEqual(out.length, 200);
  // Depth is capped, so these answer rather than spin.
  assert.ok(G.groupPath(out, out[199]).length > 0);
  assert.ok(G.subtreeKeys(out, out[0]).size > 0);
});

test('normalizeGroups keeps the Claude Desktop link fields', () => {
  const { normalizeGroups } = require('../src/renderer/groups');
  const [g] = normalizeGroups([{ id: 'g1', name: 'A', sessions: [], fromDesktop: 'cg-1', desktopIds: ['cg-1', 'cg-2', 7] }]);
  assert.equal(g.fromDesktop, 'cg-1');
  assert.deepEqual(g.desktopIds, ['cg-1', 'cg-2']);
});

test('projectRows makes one row per project, worktrees included, sorted by name', () => {
  const rows = G.projectRows([
    { cwd: '/u/code/zeta' },
    { cwd: '/u/code/alpha' },
    { cwd: '/u/code/alpha/.claude/worktrees/wt1' },
    { cwd: '/u/.claude' },
    { cwd: '' },
  ]);
  assert.deepStrictEqual(rows.map((r) => r.name), ['.claude', 'alpha', 'zeta', G.NO_FOLDER]);
  assert.equal(rows[1].sessions.length, 2);
  assert.equal(rows[1].id, '/u/code/alpha');
});

test('projectRows names the parent when two folders share a name', () => {
  const rows = G.projectRows([{ cwd: '/u/GF4/server' }, { cwd: '/u/Other/server' }, { cwd: '/u/solo' }]);
  assert.deepStrictEqual(rows.map((r) => [r.name, r.suffix]), [['server', 'GF4'], ['server', 'Other'], ['solo', null]]);
});

test('isClaimed walks up the parent links to a grouped chat, and survives a loop', () => {
  const parents = new Map([['c', 'b'], ['b', 'a'], ['x', 'y'], ['y', 'x']]);
  const parentOf = (k) => parents.get(k);
  const grouped = new Set(['a']);
  assert.equal(G.isClaimed('c', grouped, parentOf), true);
  assert.equal(G.isClaimed('a', grouped, parentOf), true);
  assert.equal(G.isClaimed('x', grouped, parentOf), false);
  assert.equal(G.isClaimed('lone', grouped, parentOf), false);
});

/* --------------------------- mergeDesktopGroups --------------------------- */

const merge = (groups, incoming, { keys = {}, seen = new Set() } = {}) => {
  let n = 0;
  const result = G.mergeDesktopGroups(groups, incoming, {
    keyOf: new Map(Object.entries(keys)),
    seen,
    newId: () => `new${++n}`,
  });
  return { ...result, seen };
};

test('mergeDesktopGroups imports a new Desktop group with the chats it can see', () => {
  const { groups, added, toppedUp, seen } = merge([], [{ id: 'd1', name: 'Work', sessionIds: ['s1', 's2', 'gone'] }], {
    keys: { s1: 'p:s1', s2: 'p:s2' },
  });
  assert.deepStrictEqual(groups, [{ id: 'new1', name: 'Work', parentId: null, sessions: ['p:s1', 'p:s2'], fromDesktop: 'd1' }]);
  assert.strictEqual(added, 1);
  assert.strictEqual(toppedUp, 0);
  assert.deepStrictEqual([...seen], ['d1']);
});

test('mergeDesktopGroups leaves chats already filed where they are', () => {
  const mine = g('a', 'Mine', null, ['p:s1']);
  const { groups } = merge([mine], [{ id: 'd1', name: 'Work', sessionIds: ['s1', 's2'] }], { keys: { s1: 'p:s1', s2: 'p:s2' } });
  assert.deepStrictEqual(mine.sessions, ['p:s1']);
  assert.deepStrictEqual(groups[1].sessions, ['p:s2']);
});

test('mergeDesktopGroups does not recreate a group deleted here', () => {
  const { groups, added } = merge([], [{ id: 'd1', name: 'Work', sessionIds: ['s1'] }], {
    keys: { s1: 'p:s1' },
    seen: new Set(['d1']),
  });
  assert.deepStrictEqual(groups, []);
  assert.strictEqual(added, 0);
});

test('mergeDesktopGroups marks an empty group seen without creating it', () => {
  const { groups, seen } = merge([], [{ id: 'd1', name: 'Work', sessionIds: ['nowhere'] }]);
  assert.deepStrictEqual(groups, []);
  assert.ok(seen.has('d1'));
});

test('mergeDesktopGroups tops up an imported group with newly visible chats', () => {
  const imported = { ...g('a', 'Work', null, ['p:s1']), fromDesktop: 'd1' };
  const { groups, added, toppedUp } = merge([imported], [{ id: 'd1', name: 'Work', sessionIds: ['s1', 's2'] }], {
    keys: { s1: 'p:s1', s2: 'p:s2' },
    seen: new Set(['d1']),
  });
  assert.strictEqual(groups.length, 1);
  assert.deepStrictEqual(imported.sessions, ['p:s1', 'p:s2']);
  assert.strictEqual(added, 0);
  assert.strictEqual(toppedUp, 1);
});

test('mergeDesktopGroups links a same-named top-level group made here', () => {
  const mine = g('a', ' work ', null, []);
  const { groups, toppedUp, seen } = merge([mine], [{ id: 'd1', name: 'Work', sessionIds: ['s1'] }], { keys: { s1: 'p:s1' } });
  assert.strictEqual(groups.length, 1);
  assert.deepStrictEqual(mine.desktopIds, ['d1']);
  assert.strictEqual(mine.fromDesktop, 'd1');
  assert.deepStrictEqual(mine.sessions, ['p:s1']);
  assert.strictEqual(toppedUp, 2, 'the link and the chat');
  assert.ok(seen.has('d1'));
});

test('mergeDesktopGroups folds same-named siblings into the one made here', () => {
  const imported = { ...g('b', 'Work', null, ['p:s2']), fromDesktop: 'd2' };
  const mine = g('a', 'work', null, ['p:s1']);
  const child = g('c', 'Sub', 'b');
  const { groups, toppedUp } = merge([imported, mine, child], []);
  assert.deepStrictEqual(groups.map((x) => x.id), ['a', 'c']);
  assert.deepStrictEqual(mine.sessions, ['p:s1', 'p:s2']);
  assert.deepStrictEqual(mine.desktopIds, ['d2']);
  assert.strictEqual(mine.fromDesktop, 'd2');
  assert.strictEqual(child.parentId, 'a');
  assert.strictEqual(toppedUp, 1);
});

test('newChatFolder is the project root of the latest chat in the group or its subgroups, else null', () => {
  const byKey = new Map([
    ['p:1', { cwd: '/a', lastModified: 1 }],
    ['p:2', { cwd: '/b/.claude/worktrees/agent-x', lastModified: 5 }],
    ['p:3', { cwd: null, lastModified: 9 }],
    ['p:4', { cwd: '/sub', lastModified: 7 }],
  ]);
  const groups = [g('x', 'X', null, ['p:1', 'p:2', 'p:3', 'p:gone']), g('y', 'Y', 'x', ['p:4']), g('e', 'E')];
  assert.strictEqual(G.newChatFolder(groups, groups[0], byKey), '/sub');
  assert.strictEqual(G.newChatFolder(groups, groups[1], byKey), '/sub');
  assert.strictEqual(G.newChatFolder([groups[0]], groups[0], byKey), '/b');
  assert.strictEqual(G.newChatFolder(groups, groups[2], byKey), null);
});

test('projectRows folds Windows spellings of one folder into one row, with a real path as id', () => {
  const rows = G.projectRows([
    { cwd: 'C:\\proj', lastModified: 1 },
    { cwd: 'c:\\proj', lastModified: 3 },
    { cwd: 'C:/proj/', lastModified: 2 },
    { cwd: 'C:\\proj\\.claude\\worktrees\\w', lastModified: 0 },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessions.length, 4);
  assert.equal(rows[0].id, 'c:\\proj', 'the most recent chat decides the displayed path');
  assert.equal(rows[0].key, 'c:\\proj');
});

test('projectRows keeps POSIX folders that differ in case or prefix apart', () => {
  const rows = G.projectRows([{ cwd: '/Users/mai' }, { cwd: '/Users/mailer' }, { cwd: '/users/mai' }, { cwd: '/Users/mai/' }]);
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.key === '/Users/mai').sessions.length, 2);
});

test('newChatFolder returns a real path of the latest chat for a Windows folder', () => {
  const groups = [g('a', 'A', null, ['k1', 'k2'])];
  const byKey = new Map([
    ['k1', { cwd: 'C:\\proj', lastModified: 1 }],
    ['k2', { cwd: 'c:\\proj\\.claude\\worktrees\\w', lastModified: 2 }],
  ]);
  assert.equal(G.newChatFolder(groups, groups[0], byKey), 'c:\\proj');
});

test('projectRows: on a tie in lastModified the first-seen path is the row id', () => {
  const rows = G.projectRows([{ cwd: 'C:\\Proj', lastModified: 5 }, { cwd: 'c:/proj', lastModified: 5 }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'C:\\Proj');
});

test('projectRows folds UNC spellings into one row', () => {
  const rows = G.projectRows([{ cwd: '\\\\Srv\\Share\\p' }, { cwd: '//srv/share/p/' }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, '\\\\srv\\share\\p');
});
