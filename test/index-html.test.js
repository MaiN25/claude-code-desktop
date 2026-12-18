'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
const sdk = fs.readFileSync(path.join(__dirname, '../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts'), 'utf8');

const optionValues = (id) => {
  const select = html.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`));
  assert.ok(select, `#${id} exists`);
  return [...select[1].matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
};

test('every value in the permission picker is an SDK PermissionMode', () => {
  const type = sdk.match(/type PermissionMode = ([^;]+);/);
  assert.ok(type, 'PermissionMode found in sdk.d.ts');
  const modes = [...type[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  const values = optionValues('permission-mode');
  assert.ok(values.length >= 5);
  for (const value of values) assert.ok(modes.includes(value), `${value} is a PermissionMode`);
});

test('the subagent model picker offers inherit and the three tiers', () => {
  assert.deepEqual(optionValues('subagent-select'), ['inherit', 'haiku', 'sonnet', 'opus']);
});
