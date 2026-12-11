'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readDesktopGroups } = require('../src/main/desktop-groups');

/** A store laid out the way Claude Desktop lays one out, plus its config. */
function fakeDesktop({ groups, assignments, order, records }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-dg-'));
  const account = 'acct-1';
  const workspace = 'ws-1';
  const dir = path.join(root, 'claude-code-sessions', account, workspace);
  fs.mkdirSync(dir, { recursive: true });
  for (const [record, cliSessionId] of Object.entries(records)) {
    fs.writeFileSync(path.join(dir, `${record}.json`), JSON.stringify({ cliSessionId }));
  }
  const config = path.join(root, 'claude_desktop_config.json');
  fs.writeFileSync(config, JSON.stringify({
    preferences: {
      epitaxyPrefs: {
        'dframe-group-scopes': {
          [`${account}/${workspace}`]: { groups, assignments, order },
        },
      },
    },
  }));
  return { root, config };
}

test('a Desktop group arrives with the chats it holds', () => {
  const { root, config } = fakeDesktop({
    groups: [{ id: 'cg-1', name: 'GF3 Security Fixes', mode: 'code' }],
    assignments: { 'code:local_a': 'cg-1', 'code:local_b': 'cg-1' },
    order: { 'cg-1': ['code:local_b', 'code:local_a'] },
    records: { local_a: 'sess-a', local_b: 'sess-b' },
  });
  try {
    const [group] = readDesktopGroups({ configs: [config], legOf: new Map() });
    assert.equal(group.name, 'GF3 Security Fixes');
    // The arrangement the person made is kept.
    assert.deepEqual(group.sessionIds, ['sess-b', 'sess-a']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a member whose chat has since compacted points at the live leg', () => {
  const { root, config } = fakeDesktop({
    groups: [{ id: 'cg-1', name: 'Group', mode: 'code' }],
    assignments: { 'code:local_a': 'cg-1' },
    order: {},
    records: { local_a: 'old-leg' },
  });
  try {
    const legOf = new Map([['old-leg', 'new-leg']]);
    const [group] = readDesktopGroups({ configs: [config], legOf });
    assert.deepEqual(group.sessionIds, ['new-leg']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('two legs of one chat collapse to a single member', () => {
  const { root, config } = fakeDesktop({
    groups: [{ id: 'cg-1', name: 'Group', mode: 'code' }],
    assignments: { 'code:local_a': 'cg-1', 'code:local_b': 'cg-1' },
    order: {},
    records: { local_a: 'leg-1', local_b: 'leg-2' },
  });
  try {
    const legOf = new Map([['leg-1', 'leg-2']]);
    const [group] = readDesktopGroups({ configs: [config], legOf });
    assert.deepEqual(group.sessionIds, ['leg-2']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a chat reassigned away from a group is not counted in it', () => {
  const { root, config } = fakeDesktop({
    groups: [{ id: 'cg-1', name: 'One' }, { id: 'cg-2', name: 'Two' }],
    // Still listed in cg-1's order, but assigned to cg-2.
    assignments: { 'code:local_a': 'cg-2' },
    order: { 'cg-1': ['code:local_a'] },
    records: { local_a: 'sess-a' },
  });
  try {
    const groups = readDesktopGroups({ configs: [config], legOf: new Map() });
    assert.deepEqual(groups.find((g) => g.id === 'cg-1').sessionIds, []);
    assert.deepEqual(groups.find((g) => g.id === 'cg-2').sessionIds, ['sess-a']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a member key cannot walk out of the store directory', () => {
  const { root, config } = fakeDesktop({
    groups: [{ id: 'cg-1', name: 'Group' }],
    assignments: { 'code:../../../../etc/passwd': 'cg-1' },
    order: {},
    records: { local_a: 'sess-a' },
  });
  try {
    const [group] = readDesktopGroups({ configs: [config], legOf: new Map() });
    assert.deepEqual(group.sessionIds, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a config with no groups, or a broken one, yields nothing and does not throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-dg-'));
  const empty = path.join(dir, 'empty.json');
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(empty, JSON.stringify({ preferences: { epitaxyPrefs: {} } }));
  fs.writeFileSync(broken, '{ not json');
  try {
    assert.deepEqual(readDesktopGroups({ configs: [empty, broken], legOf: new Map() }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
