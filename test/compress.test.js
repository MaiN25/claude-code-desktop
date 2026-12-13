'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compressText, tidyText, _internal } = require('../src/main/compress');
const toolStore = require('../src/main/tool-store');

const issues = Array.from({ length: 300 }, (_, i) => ({
  key: `PROJ-${1000 + i}`,
  summary: `Ticket number ${i} about the lobby screen`,
  status: i === 177 ? 'Failed: deploy error' : 'Open',
  assignee: null,
  description: 'Long text '.repeat(80),
}));

test('JSON under the limit is minified, uniform arrays become a table, nothing dropped', () => {
  const pretty = JSON.stringify({ issues: issues.slice(0, 5), total: 5 }, null, 2);
  const r = compressText(pretty, pretty.length - 1);
  assert.equal(r.kind, 'json');
  assert.equal(r.lossy, false);
  const parsed = JSON.parse(r.text);
  assert.deepEqual(parsed.issues.columns, ['key', 'summary', 'status', 'assignee', 'description']);
  assert.equal(parsed.issues.rows.length, 5);
  assert.equal(parsed.total, 5);
});

test('a long JSON array keeps head, tail, error rows and the fields after it', () => {
  const text = JSON.stringify({ issues, total: 300, nextCursor: 'abc123' }, null, 2);
  const r = compressText(text, 8_000);
  assert.ok(r.text.length <= 8_000, `${r.text.length} chars`);
  assert.equal(r.lossy, true);
  const parsed = JSON.parse(r.text);
  assert.equal(parsed.nextCursor, 'abc123', 'the paging cursor at the end survives');
  assert.equal(parsed.total, 300);
  const keys = parsed.issues.rows.map((row) => row[0]);
  assert.ok(keys.includes('PROJ-1000') && keys.includes('PROJ-1299'), 'head and tail');
  assert.ok(keys.includes('PROJ-1177'), 'the row that mentions an error');
  assert.match(parsed.issues.omitted, /more items omitted \(300 in all\)/);
});

test('logs collapse similar lines and keep errors with their stack', () => {
  const lines = [];
  for (let i = 0; i < 2_000; i += 1) lines.push(`2026-12-12T10:00:${String(i % 60).padStart(2, '0')} INFO request ${i} served in ${i % 90}ms`);
  lines.splice(1_500, 0, '2026-12-12T10:25:00 ERROR payment failed for order 77', '    at charge (pay.js:42)', '    at handle (srv.js:9)');
  const r = compressText(lines.join('\n'), 4_000);
  assert.equal(r.kind, 'log');
  assert.ok(r.text.length <= 4_000);
  assert.match(r.text, /ERROR payment failed/);
  assert.match(r.text, /at charge \(pay\.js:42\)/);
  assert.match(r.text, /\(\+199\d similar\)/);
  assert.ok(r.text.split('\n').length >= 5, 'a few samples of the pattern, not one');
});

test('search results keep a few matches per file with counts', () => {
  const lines = [];
  for (let f = 0; f < 40; f += 1) for (let n = 1; n <= 30; n += 1) lines.push(`src/file${f}.js:${n}: const value${n} = compute(${n});`);
  const r = compressText(lines.join('\n'), 6_000);
  assert.equal(r.kind, 'search');
  assert.ok(r.text.length <= 6_000);
  assert.match(r.text, /src\/file0\.js: \(\+\d+ more matches\)/);
  assert.match(r.text, /src\/file39\.js:1:/, 'every file still listed');
});

test('line tables keep header, edges and error rows', () => {
  const rows = Array.from({ length: 500 }, (_, i) => `  ${i},player_${i},${i === 250 ? 'error: timeout' : 'ok'}`);
  const text = ['results[500]{id,name,state}:', ...rows, 'truncated: false'].join('\n');
  const r = compressText(text, 3_000);
  assert.equal(r.kind, 'table');
  assert.ok(r.text.length <= 3_000);
  assert.match(r.text, /^results\[500\]/);
  assert.match(r.text, /error: timeout/);
  assert.match(r.text, /truncated: false/);
  assert.match(r.text, /more rows/);
});

test('plain text keeps head and tail at line boundaries', () => {
  const text = Array.from({ length: 1_000 }, (_, i) => `paragraph ${i} ${'words '.repeat(10)}`).join('\n');
  const r = compressText(text, 5_000);
  assert.ok(r.text.length <= 5_000);
  assert.ok(r.text.startsWith('paragraph 0 '));
  assert.match(r.text, /paragraph 999 /);
  assert.match(r.text, /lines omitted/);
});

test('tidy only removes what carries no information', () => {
  const t = tidyText('a\na\na\n\n\n\nb  \u001b[31mred\u001b[0m');
  assert.equal(t.text, 'a  (×3)\n\nb\nred'.replace('b\nred', 'b  red'));
  assert.deepEqual(_internal.collapseRepeats(['x', 'x', '', '', 'y']), ['x  (×2)', '', 'y']);
});

test('the store saves a private copy and sweeps old ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-store-'));
  try {
    const file = toolStore.save(dir, 'full reply', { tool: 'mcp__srv__list issues' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'full reply');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(path.basename(file), /^mcp__srv__list_issues-[0-9a-f]{16}\.txt$/);
    assert.equal(toolStore.sweep(dir, { now: Date.now() + 8 * 24 * 3600 * 1000 }), 1);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('long ids are never rounded: such JSON is left as text', () => {
  const text = `{\n  "id": 12345678901234567890,\n  "pad": "${'x'.repeat(9_000)}"\n}`;
  assert.match(tidyText(text).text, /12345678901234567890/);
  assert.match(compressText(text, 2_000).text, /12345678901234567890/);
});

test('a lossless table needs every key in every row', () => {
  assert.equal(_internal.asTable([{ a: 1, b: 2 }, { a: 1 }, { a: 1, b: null }], true), null);
  assert.ok(_internal.asTable([{ a: 1, b: 2 }, { a: 1, b: 3 }, { a: 1, b: null }], true));
});

test('Windows line endings are normalised', () => {
  const r = compressText(`${'ok\r\n'.repeat(3_000)}done\r\n`, 500);
  assert.ok(!r.text.includes('\r'));
  assert.match(r.text, /ok {2}\(×3000\)/);
});

test('very long single lines stay fast', () => {
  for (const text of ['a.'.repeat(50_000), '/'.repeat(100_000), `a${' '.repeat(100_000)}b`]) {
    const start = Date.now();
    compressText(text, 5_000);
    tidyText(text);
    assert.ok(Date.now() - start < 200, `${Date.now() - start}ms`);
  }
});

test('the saved copy of JSON has one record per line, led by its path', () => {
  const { searchableCopy } = require('../src/main/compress');
  const copy = searchableCopy(JSON.stringify({ total: 2, issues: [{ key: 'A-1', summary: 'first' }, { key: 'A-2', summary: 'second' }], nextCursor: 'c' }, null, 2));
  assert.equal(copy.records, true);
  assert.deepEqual(copy.text.split('\n'), [
    'total: 2',
    'issues[0]: {"key":"A-1","summary":"first"}',
    'issues[1]: {"key":"A-2","summary":"second"}',
    'nextCursor: "c"',
  ]);
  assert.equal(searchableCopy('plain log\nline').records, false);
});

test('saved copies live in a path with no spaces', () => {
  const saved = process.env.CCD_DATA_DIR;
  delete process.env.CCD_DATA_DIR;
  try {
    assert.ok(!/\s/.test(toolStore.dirOf(toolStore.root())), toolStore.dirOf(toolStore.root()));
  } finally {
    if (saved !== undefined) process.env.CCD_DATA_DIR = saved;
  }
});
