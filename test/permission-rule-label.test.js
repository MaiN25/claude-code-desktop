'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// transcript-cards.js is DOM-bound, so pull the pure helper out of the source.
const src = fs.readFileSync(path.join(__dirname, '../src/renderer/transcript-cards.js'), 'utf8');
const body = src.match(/function bashRuleLabel[\s\S]*?\n}\n/)[0];
const bashRuleLabel = new Function(`${body}; return bashRuleLabel;`)();

test('bash rules read as plain language', () => {
  assert.equal(bashRuleLabel('echo hi *'), 'commands starting with `echo hi`');
  assert.equal(bashRuleLabel('npm run:*'), 'commands starting with `npm run`');
});

test('an exact bash rule is shown as is', () => {
  assert.equal(bashRuleLabel('git status'), 'git status');
});

test('a long prefix is shortened', () => {
  assert.match(bashRuleLabel(`${'x'.repeat(40)} *`), /^commands starting with `x{23}…`$/);
});
