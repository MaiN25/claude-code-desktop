'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { blocksOf, toolResultText, eachLine, transcriptIndex, transcriptFile } = require('../src/main/transcript-io');

const made = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-tio-'));
  made.push(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** A config folder with transcripts in two projects and a sub-agent transcript below one. */
function configWith(files) {
  const config = tmp();
  for (const rel of files) {
    const full = path.join(config, 'projects', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '{}\n');
  }
  return config;
}

test('content is always a list of blocks', () => {
  assert.deepEqual(blocksOf('hi'), [{ type: 'text', text: 'hi' }]);
  assert.deepEqual(blocksOf(undefined), []);
  const blocks = [{ type: 'tool_result' }];
  assert.equal(blocksOf(blocks), blocks);
});

test('a tool result reads as its text parts, images only when asked', () => {
  const content = [{ type: 'text', text: 'one' }, { type: 'image' }, null, { type: 'text', text: 'two' }];
  assert.equal(toolResultText(content), 'one\ntwo');
  assert.equal(toolResultText(content, { images: true }), 'one\n[image]\ntwo');
  assert.equal(toolResultText('plain'), 'plain');
  assert.equal(toolResultText({ odd: true }), '');
});

test('lines are read in order and reading stops when asked', async () => {
  const file = path.join(tmp(), 'lines.jsonl');
  fs.writeFileSync(file, 'a\nb\r\nc\nd\n');
  const all = [];
  await eachLine(file, (line) => all.push(line));
  assert.deepEqual(all, ['a', 'b', 'c', 'd']);
  const some = [];
  await eachLine(file, (line) => some.push(line), { stop: () => some.length >= 2 });
  assert.deepEqual(some, ['a', 'b']);
});

test('a missing file gives no lines instead of an error', async () => {
  const seen = [];
  await eachLine(path.join(tmp(), 'gone.jsonl'), (line) => seen.push(line));
  assert.deepEqual(seen, []);
});

test('the index lists top-level transcripts of every project, not sub-agents', () => {
  const config = configWith(['-proj-a/s1.jsonl', '-proj-a/s1/subagents/agent-x.jsonl', '-proj-b/s2.jsonl', '-proj-b/notes.txt']);
  const index = transcriptIndex(config);
  assert.deepEqual([...index.keys()].sort(), ['s1', 's2']);
  assert.equal(index.get('s2'), path.join(config, 'projects', '-proj-b', 's2.jsonl'));
  assert.equal(transcriptIndex('').size, 0, 'no folder, no relative lookups');
  assert.equal(transcriptIndex(path.join(tmp(), 'none')).size, 0);
});

test('a lookup finds a transcript written after the last index', () => {
  const config = configWith(['-p/old.jsonl']);
  assert.ok(transcriptFile(config, 'old'));
  assert.equal(transcriptFile(config, 'new'), null);
  fs.writeFileSync(path.join(config, 'projects', '-p', 'new.jsonl'), '{}\n');
  assert.equal(transcriptFile(config, 'new'), path.join(config, 'projects', '-p', 'new.jsonl'));
  fs.rmSync(path.join(config, 'projects', '-p', 'old.jsonl'));
  assert.equal(transcriptFile(config, 'old'), null, 'a removed file is not returned from the old index');
});

test('a session id cannot reach outside the projects folder', () => {
  const config = configWith(['-p/s.jsonl']);
  fs.writeFileSync(path.join(config, 'outside.jsonl'), '{}\n');
  assert.equal(transcriptFile(config, '../../outside'), null);
});
