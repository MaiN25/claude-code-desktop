'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readJson, writeJson } = require('../src/main/json-file');

const made = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-json-'));
  made.push(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const quiet = { error: () => {} };

test('a missing or broken file reads as the fallback', () => {
  const dir = tmp();
  assert.deepEqual(readJson(path.join(dir, 'none.json'), { empty: true }), { empty: true });
  fs.writeFileSync(path.join(dir, 'torn.json'), '{"a":');
  assert.equal(readJson(path.join(dir, 'torn.json')), null);
  assert.ok(fs.existsSync(path.join(dir, 'torn.json')), 'left where it was unless asked');
});

test('a broken file can be moved aside so a later write cannot replace it', () => {
  const dir = tmp();
  const file = path.join(dir, 'prefs.json');
  fs.writeFileSync(file, '{"groups": [');
  assert.deepEqual(readJson(file, {}, { moveAsideIfBroken: true, log: quiet }), {});
  assert.equal(fs.existsSync(file), false);
  const aside = fs.readdirSync(dir).find((n) => n.startsWith('prefs.json.broken-'));
  assert.ok(aside);
  assert.equal(fs.readFileSync(path.join(dir, aside), 'utf8'), '{"groups": [');
});

test('a write creates the folder, replaces the file whole and leaves no temp file', () => {
  const dir = path.join(tmp(), 'nested', 'deeper');
  const file = path.join(dir, 'data.json');
  writeJson(file, { a: 1 });
  writeJson(file, { b: [1, 2] }, { indent: 2 });
  assert.deepEqual(readJson(file), { b: [1, 2] });
  assert.match(fs.readFileSync(file, 'utf8'), /\n {2}"b"/);
  assert.deepEqual(fs.readdirSync(dir), ['data.json']);
});

test('a private file is written at the mode asked for, even over a looser temp file', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const file = path.join(dir, 'providers.json');
  fs.writeFileSync(`${file}.tmp`, 'left by a crash', { mode: 0o644 });
  writeJson(file, [{ id: 'ai' }], { mode: 0o600 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
