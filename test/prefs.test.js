'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { rendererPrefs, rendererPatchProblem, costPrefs } = require('../src/main/prefs');

test('the renderer starts from defaults when nothing was saved', () => {
  const prefs = rendererPrefs({});
  assert.equal(prefs.model, null);
  assert.equal(prefs.effort, null, "Claude Code's own effort unless one was chosen");
  assert.equal(prefs.model, null);
  assert.equal(prefs.sidebarMode, 'recent');
  assert.equal(prefs.theme, 'system');
  assert.equal(prefs.keepAwake, false);
  assert.equal(prefs.sidebarWidth, null);
  assert.deepEqual(prefs.groups, []);
  assert.deepEqual(prefs.chatModels, {});
  assert.deepEqual(prefs.shortcuts, {});
  for (const [key, value] of Object.entries(costPrefs({}))) assert.deepEqual(prefs[key], value, key);
});

test('saved prefs reach the renderer, odd shapes do not', () => {
  const prefs = rendererPrefs({ effort: null, groups: 'not a list', chatModels: 'x', sidebarMode: 'group', pinned: ['a'], theme: 'dark' });
  assert.equal(prefs.effort, null, 'an effort cleared on purpose stays cleared');
  assert.deepEqual(prefs.groups, []);
  assert.deepEqual(prefs.chatModels, {});
  assert.equal(prefs.sidebarMode, 'group');
  assert.deepEqual(prefs.pinned, ['a']);
  assert.equal(prefs.theme, 'dark');
});

test('the renderer may write only its own prefs, with the right types', () => {
  assert.equal(rendererPatchProblem({}), null);
  assert.equal(rendererPatchProblem({ theme: 'dark', pinned: ['a'], sidebarWidth: 280, model: null, compactAt: null }), null);
  assert.equal(rendererPatchProblem({ panelWidth: null, keepAwake: true, mcpOff: {} }), null);
  assert.match(rendererPatchProblem({ windowWidth: 10 }), /windowWidth/);
  assert.match(rendererPatchProblem({ advancedTools: true }), /advancedTools/, 'set by hand in prefs.json only');
  assert.match(rendererPatchProblem({ toString: 'x' }), /toString/);
  assert.match(rendererPatchProblem({ pinned: 'a' }), /pinned/);
  assert.match(rendererPatchProblem({ keepAwake: 'yes' }), /keepAwake/);
  assert.match(rendererPatchProblem({ mcpOff: [] }), /mcpOff/);
});

test("a chat's output style is stored with its model and effort", () => {
  const chatModels = { 'p:abc': { model: 'm', effort: 'high', outputStyle: 'Learning' } };
  assert.deepEqual(rendererPrefs({ chatModels }).chatModels, chatModels);
});
