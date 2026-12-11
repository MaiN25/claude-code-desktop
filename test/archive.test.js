'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.CCD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-archive-'));
const { gzipFile, gunzipFile } = require('../src/main/archive');

test('gzip then gunzip gives back the same bytes and timestamp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-gz-'));
  const file = path.join(dir, 's.jsonl');
  const body = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ type: 'user', i, text: 'hello world '.repeat(5) })).join('\n');
  fs.writeFileSync(file, body);
  const old = new Date('2026-01-02T03:04:05Z');
  fs.utimesSync(file, old, old);

  const { before, after } = await gzipFile(file);
  assert.equal(fs.existsSync(file), false, 'original removed only after verification');
  assert.ok(after < before / 3, `compressed well (${after} of ${before})`);

  await gunzipFile(`${file}.gz`);
  assert.equal(fs.readFileSync(file, 'utf8'), body);
  assert.equal(fs.statSync(file).mtime.getTime(), old.getTime());
  assert.equal(fs.existsSync(`${file}.gz`), false);
});

test('restore never overwrites a file that came back meanwhile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-gz-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, 'one');
  await gzipFile(file);
  fs.writeFileSync(file, 'newer');
  await assert.rejects(gunzipFile(`${file}.gz`), /already exists/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'newer');
});
