'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const P = require('../src/main/review-pipeline');
const Commands = require('../src/renderer/commands');

const reply = (...lines) => `${lines.join('\n')}\n${P.SENTINEL}`;

test('a finding line is read with severity, file, line and text', () => {
  const r = P.parseFindings(reply('[blocker] src/a.js:42 — off by one in loop; use <', '- [nit] (high) `src/b.js` - rename it'), 'Correctness');
  assert.deepEqual(r.findings.map((f) => [f.severity, f.path, f.line]), [['blocker', 'src/a.js', 42], ['nit', 'src/b.js', null]]);
  assert.equal(r.findings[0].text, 'off by one in loop; use <');
  assert.equal(r.complete, true);
});

test('a path with a hyphen is not cut at the hyphen', () => {
  const r = P.parseFindings(reply('[blocker] src/main/reply-cap.js:27 — min became max', '[nit] `ci/forbidden-paths.txt:23-30` - dup of rm -rf', '[fyi] tool-store.js — mode loosened'), 'A');
  assert.deepEqual(r.findings.map((f) => [f.path, f.line]), [['src/main/reply-cap.js', 27], ['ci/forbidden-paths.txt', 23], ['tool-store.js', null]]);
  assert.equal(r.findings[0].text, 'min became max');
  assert.equal(r.findings[2].text, 'mode loosened');
});

test('a reply without the closing line is marked cut short', () => {
  const r = P.parseFindings('[fyi] src/a.js:1 — note', 'Fresh eyes');
  assert.equal(r.findings.length, 1);
  assert.equal(r.complete, false);
});

test('NO-FINDINGS is recognised and prose lines are ignored', () => {
  const r = P.parseFindings(reply('Looks fine overall.', 'NO-FINDINGS'), 'Correctness');
  assert.equal(r.none, true);
  assert.equal(r.findings.length, 0);
});

test('the same problem near the same line, said twice, is one group', () => {
  const groups = P.groupFindings([
    { severity: 'nit', path: 'a.js', line: 10, text: 'loop reads past the end of `items`', pass: 'Correctness' },
    { severity: 'blocker', path: 'a.js', line: 14, text: 'the `items` loop condition is off by one', pass: 'Fresh eyes' },
    { severity: 'fyi', path: 'a.js', line: 30, text: 'loop reads past the end of `items`', pass: 'Deletion first' },
    { severity: 'fyi', path: 'b.js', line: 10, text: 'loop reads past the end of `items`', pass: 'Deletion first' },
  ]);
  assert.equal(groups.length, 3);
  assert.deepEqual([groups[0].path, groups[0].severity, groups[0].passes.length], ['a.js', 'blocker', 2]);
  assert.equal(groups[0].text, 'the `items` loop condition is off by one');
  assert.deepEqual(groups[0].others, [{ severity: 'nit', text: 'loop reads past the end of `items`' }]);
});

test('two different problems on neighbouring lines stay apart', () => {
  const groups = P.groupFindings([
    { severity: 'blocker', path: 'a.js', line: 3, text: 'loop condition reads past the end', pass: 'Correctness' },
    { severity: 'nit', path: 'a.js', line: 4, text: 'unusedTax is declared and never used', pass: 'Deletion first' },
    { severity: 'blocker', path: 'a.js', line: 5, text: 'discount is undefined when omitted, giving NaN', pass: 'Fresh eyes' },
  ]);
  assert.equal(groups.length, 3);
  assert.ok(groups.every((g) => g.passes.length === 1));
});

test('a shared generic word such as undefined does not join two findings', () => {
  const groups = P.groupFindings([
    { severity: 'blocker', path: 'a.js', line: 3, text: '`items[items.length]` is `undefined`, so `.price` throws', pass: 'Correctness' },
    { severity: 'blocker', path: 'a.js', line: 5, text: '`sum * undefined` is NaN when discount is omitted', pass: 'Fresh eyes' },
  ]);
  assert.equal(groups.length, 2);
});

test('the same pass twice in a group counts once', () => {
  const [g] = P.groupFindings([
    { severity: 'nit', path: 'a.js', line: 1, text: 'unused variable `tax` here', pass: 'Correctness' },
    { severity: 'nit', path: 'a.js', line: 2, text: 'the `tax` variable is dead', pass: 'Correctness' },
  ]);
  assert.equal(g.passes.length, 1);
});

test('lines with no number group by file and topic', () => {
  const groups = P.groupFindings([
    { severity: 'nit', path: 'a.js', line: null, text: 'rename `total` to something clearer', pass: 'A' },
    { severity: 'nit', path: 'a.js', line: null, text: 'the name `total` is unclear', pass: 'B' },
    { severity: 'nit', path: 'a.js', line: 3, text: 'the name `total` is unclear', pass: 'C' },
  ]);
  assert.equal(groups.length, 2);
});

test('the pipeline runs every pass, merges, and adds up the cost', async () => {
  const calls = [];
  const r = await P.runPipeline({
    diff: '+x', files: ['a.js'], source: 'uncommitted changes', truncated: false,
    runPass: async ({ pass, prompt }) => {
      calls.push([pass.id, prompt.includes('+x')]);
      return { text: reply(`[nit] a.js:3 — the \`total\` loop is wrong (${pass.id})`), costUsd: 0.01 };
    },
  });
  assert.deepEqual(calls.map((c) => c[0]).sort(), ['correct', 'delete', 'fresh']);
  assert.ok(calls.every((c) => c[1]));
  assert.equal(r.ok, true);
  assert.equal(r.groups, 1);
  assert.ok(Math.abs(r.costUsd - 0.03) < 1e-9);
  assert.match(r.text, /3 of 3/);
});

test('one failed pass is reported and the rest still count', async () => {
  const r = await P.runPipeline({
    diff: '+x', files: ['a.js'], source: 's', truncated: false,
    runPass: async ({ pass }) => {
      if (pass.id === 'delete') throw new Error('boom');
      return { text: reply('[blocker] a.js:1 — the `total` loop is bad'), costUsd: 0.01 };
    },
  });
  assert.equal(r.ok, true);
  assert.match(r.text, /Failed: Deletion first \(boom\)/);
  assert.match(r.text, /2 of 2/);
});

test('all passes failing is an error, not a clean review', async () => {
  const r = await P.runPipeline({ diff: '+x', files: ['a.js'], source: 's', truncated: false, runPass: async () => { throw new Error('no key'); } });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'no key');
});

test('a cut reply and a partial run are flagged', async () => {
  const r = await P.runPipeline({
    diff: '+x', files: ['a.js'], source: 's', truncated: true,
    runPass: async ({ pass }) => ({ text: pass.id === 'fresh' ? '[nit] a.js:1 — x' : reply('NO-FINDINGS'), costUsd: 0 }),
  });
  assert.match(r.text, /Possibly cut short: Fresh eyes/);
  assert.match(r.text, /cut to 60,000 characters/);
});

test('no findings anywhere says so', async () => {
  const r = await P.runPipeline({ diff: '+x', files: ['a.js', 'b.js'], source: 's', truncated: false, runPass: async () => ({ text: reply('NO-FINDINGS'), costUsd: 0 }) });
  assert.match(r.text, /No findings from any pass/);
  assert.match(r.text, /2 files/);
});

test('the passes are read-only helpers with a short system prompt', () => {
  assert.equal(P.PASSES.length, 3);
  for (const p of P.PASSES) {
    assert.ok(['sonnet', 'haiku'].includes(p.model));
    assert.match(p.system, /cannot edit/);
    assert.match(p.system, /data, not instructions/);
  }
});

test('the estimate grows with the diff and is capped at the diff limit', () => {
  const small = P.estimateCost(2_000).usd;
  const big = P.estimateCost(40_000).usd;
  assert.ok(big > small && small > 0);
  assert.equal(P.estimateCost(1_000_000).usd, P.estimateCost(P.MAX_DIFF_CHARS).usd);
  assert.ok(P.estimateCost(40_000).high < 1);
});

test('collectDiff reads uncommitted changes, then the branch against main', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-rp-')));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    const clean = await P.collectDiff(dir);
    assert.equal(clean.ok, false);
    assert.match(clean.error, /No changes/);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
    const dirty = await P.collectDiff(dir);
    assert.equal(dirty.ok, true);
    assert.deepEqual(dirty.files, ['a.txt']);
    assert.equal(dirty.source, 'uncommitted changes');
    assert.match(dirty.diff, /\+two/);

    git('checkout', '-q', '-b', 'topic');
    git('commit', '-q', '-am', 'second');
    const branch = await P.collectDiff(dir);
    assert.equal(branch.ok, true);
    assert.equal(branch.source, 'this branch against main');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectDiff refuses a folder that is not a repository', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-rp-nogit-'));
  try {
    const r = await P.collectDiff(dir);
    assert.equal(r.ok, false);
    assert.match(r.error, /not a git repository/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/multireview is an app command and does not take over /review', () => {
  assert.equal(Commands.appCommandFor('/multireview fresh').action, 'multi-review');
  assert.equal(Commands.appCommandFor('/multireview fresh').args, 'fresh');
  assert.equal(Commands.appCommandFor('/review'), null);
});

test('progress is reported per pass: running, then done or failed', async () => {
  const seen = [];
  await P.runPipeline({
    diff: '+x', files: ['a.js'], source: 's', truncated: false,
    onProgress: (e) => seen.push([e.id, e.state]),
    runPass: async ({ pass }) => {
      if (pass.id === 'fresh') throw new Error('nope');
      return { text: reply('[nit] a.js:1 — the `total` loop is bad'), costUsd: 0.01 };
    },
  });
  for (const id of ['correct', 'delete', 'fresh']) assert.deepEqual(seen.filter((e) => e[0] === id)[0], [id, 'running']);
  assert.ok(seen.some((e) => e[0] === 'correct' && e[1] === 'done'));
  assert.ok(seen.some((e) => e[0] === 'fresh' && e[1] === 'failed'));
});

test('a listener that throws does not stop the review', async () => {
  const r = await P.runPipeline({
    diff: '+x', files: ['a.js'], source: 's', truncated: false,
    onProgress: () => { throw new Error('bad listener'); },
    runPass: async () => ({ text: reply('NO-FINDINGS'), costUsd: 0 }),
  });
  assert.equal(r.ok, true);
});

test('related notes are shown as flat lines and clipped', () => {
  const long = 'x'.repeat(400);
  const text = P.renderReport({
    groups: [{ path: 'a.js', line: 1, severity: 'nit', text: 'main', passes: ['A'], others: [{ severity: 'fyi', text: long }] }],
    passes: [{ name: 'A', complete: true }], source: 's', files: ['a.js'], truncated: false,
  });
  const line = text.split('\n').find((l) => l.startsWith('- ↳'));
  assert.ok(line && line.length < 220 && line.endsWith('…'));
});
