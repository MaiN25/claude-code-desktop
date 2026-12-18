'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { APP_COMMANDS, mergeCommands, slashQuery, matchCommands, complete, parseSlash, appCommandFor } = require('../src/renderer/commands');

const names = (list) => list.map((c) => c.name);

test('the popup shows only while the caret is in the first word of a / message', () => {
  assert.equal(slashQuery('/', 1), '');
  assert.equal(slashQuery('/rev', 4), 'rev');
  assert.equal(slashQuery('/rev', 2), 'rev');
  assert.equal(slashQuery('/review some args', 7), 'review');
  assert.equal(slashQuery('/review some args', 8), null);
  assert.equal(slashQuery('/rev', 0), null);
  assert.equal(slashQuery('hello /rev', 10), null);
  assert.equal(slashQuery('', 0), null);
  assert.equal(slashQuery('/rev'), 'rev');
});

test('matches rank name prefix, then alias prefix, then substrings', () => {
  const list = [
    { name: 'review', aliases: [] },
    { name: 'pr-review', aliases: [] },
    { name: 'clear', aliases: ['reset', 'new'] },
    { name: 'release-notes', aliases: [] },
    { name: 'init', aliases: [] },
  ];
  assert.deepEqual(names(matchCommands(list, 're')), ['review', 'release-notes', 'clear', 'pr-review']);
  assert.deepEqual(names(matchCommands(list, 'REV')), ['review', 'pr-review']);
  assert.deepEqual(names(matchCommands(list, 'zzz')), []);
  assert.deepEqual(names(matchCommands(list, '')), ['clear', 'init', 'pr-review', 'release-notes', 'review']);
  // An exact name beats a longer one that starts the same way.
  assert.deepEqual(names(matchCommands([{ name: 'model-x', aliases: [] }, { name: 'model', aliases: [] }], 'model')), ['model', 'model-x']);
});

test('the app commands replace Claude Code entries of the same name or alias', () => {
  const merged = mergeCommands([
    { name: 'mcp', description: 'terminal screen' },
    { name: 'review', description: 'Review a PR', argumentHint: '<pr>' },
    'reset',
    '/init',
    'init',
  ]);
  const mcp = merged.filter((c) => c.name === 'mcp');
  assert.equal(mcp.length, 1);
  assert.ok(mcp[0].app);
  assert.notEqual(mcp[0].description, 'terminal screen');
  assert.ok(!merged.some((c) => c.name === 'reset'), 'an alias of /clear is not listed twice');
  assert.equal(merged.filter((c) => c.name === 'init').length, 1, 'names-only entries are kept once, without their slash');
  assert.equal(merged.find((c) => c.name === 'review').argumentHint, '<pr>');
  for (const a of APP_COMMANDS) assert.ok(merged.some((c) => c.name === a.name), `/${a.name} is offered`);
  assert.equal(mergeCommands(null).length, APP_COMMANDS.length);
});

test('completing replaces the first word and keeps what followed', () => {
  assert.deepEqual(complete('/rev', 'review'), { text: '/review ', caret: 8 });
  assert.deepEqual(complete('/rev  123 please', 'review'), { text: '/review 123 please', caret: 8 });
  assert.deepEqual(complete('/', 'clear'), { text: '/clear ', caret: 7 });
});

test('a message is an app command only when it is that command alone, with optional args', () => {
  assert.deepEqual(parseSlash('/compact  keep the plan '), { name: 'compact', args: 'keep the plan' });
  assert.equal(parseSlash('please /compact'), null);
  assert.equal(parseSlash('/usr/bin/env is missing'), null);
  assert.equal(appCommandFor('/reset').action, 'new-chat');
  assert.equal(appCommandFor('/new').name, 'clear');
  assert.equal(appCommandFor(' /MCP ').action, 'connectors');
  assert.equal(appCommandFor('/model opus').args, 'opus');
  for (const n of ['cost', 'stats']) assert.equal(appCommandFor(`/${n}`).action, 'spend');
  assert.equal(appCommandFor('/usage').action, 'usage');
  assert.equal(appCommandFor('/context').action, 'context');
  assert.equal(appCommandFor('/login').action, 'providers');
  assert.equal(appCommandFor('/permissions').action, 'permissions');
  assert.equal(appCommandFor('/allowed-tools').action, 'permissions');
  assert.equal(appCommandFor('/review 12'), null);
  assert.equal(appCommandFor('hello'), null);
});
