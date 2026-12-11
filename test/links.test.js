'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { childrenOf } = require('../src/main/links');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-links-'));

/** Write a transcript the way Claude Code does: one JSON object per line. */
function transcript(name, entries) {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

const result = (text) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text }] }] },
});

test('finds a spawned session in a tool result', async () => {
  const file = transcript('one', [
    { type: 'user', message: { role: 'user', content: 'hello' } },
    result('Started session "PR 4: payout sources" (session_id: local_1a2b3c4d-0000-0000-0000-000000000001)'),
  ]);
  const kids = await childrenOf(file);
  assert.strictEqual(kids.length, 1);
  assert.strictEqual(kids[0].title, 'PR 4: payout sources');
  assert.strictEqual(kids[0].hostId, 'local_1a2b3c4d-0000-0000-0000-000000000001');
});

test('the raw line stores escaped quotes, so the prefilter must not require one', async () => {
  // Regression: a prefilter of `Started session "` never matches, because the
  // stored line reads `Started session \"PR 4…\"`.
  const file = transcript('escaped', [
    result('Started session "PR 4" (session_id: local_aaaaaaaa-0000-0000-0000-000000000002)'),
  ]);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.includes('Started session \\"'), 'fixture should reproduce the real escaping');
  assert.ok(!raw.includes('Started session "'), 'an unescaped quote must not appear in the raw line');
  assert.strictEqual((await childrenOf(file)).length, 1);
});

test('a spawn re-recorded on resume is counted once', async () => {
  const line = result('Started session "PR 6" (session_id: local_bbbbbbbb-0000-0000-0000-000000000003)');
  const file = transcript('dupe', [line, line, line]);
  assert.strictEqual((await childrenOf(file)).length, 1);
});

test('reads the optional name field', async () => {
  const file = transcript('named', [
    result('Started session "PR 7" (session_id: local_cccccccc-0000-0000-0000-000000000004, name: bomb-whatif)'),
  ]);
  assert.strictEqual((await childrenOf(file))[0].nickname, 'bomb-whatif');
});

test('several spawns in one result are all found', async () => {
  const file = transcript('many', [
    result(
      [
        'Started session "A" (session_id: local_dddddddd-0000-0000-0000-000000000005)',
        'Started session "B" (session_id: local_dddddddd-0000-0000-0000-000000000006)',
      ].join('\n'),
    ),
  ]);
  const kids = await childrenOf(file);
  assert.deepStrictEqual(
    kids.map((k) => k.title),
    ['A', 'B'],
  );
});

test('a plain-string tool result is read too', async () => {
  const file = transcript('string', [
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            content: 'Started session "C" (session_id: local_eeeeeeee-0000-0000-0000-000000000007)',
          },
        ],
      },
    },
  ]);
  assert.strictEqual((await childrenOf(file)).length, 1);
});

test('unrelated transcripts and prose mentions yield nothing', async () => {
  const file = transcript('none', [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'I Started session work' }] } },
    result('Nothing was started here'),
  ]);
  assert.deepStrictEqual(await childrenOf(file), []);
});

test('a truncated last line does not throw', async () => {
  const file = path.join(dir, 'torn.jsonl');
  fs.writeFileSync(
    file,
    JSON.stringify(result('Started session "D" (session_id: local_ffffffff-0000-0000-0000-000000000008)')) +
      '\n{"type":"user","message":{"content":[{"type":"tool_result","content":"Started session ',
  );
  assert.strictEqual((await childrenOf(file)).length, 1);
});

test('a missing file is empty, not an error', async () => {
  assert.deepStrictEqual(await childrenOf(path.join(dir, 'nope.jsonl')), []);
});

test('results are recomputed when the file grows', async () => {
  const file = transcript('grow', [
    result('Started session "E" (session_id: local_11111111-0000-0000-0000-000000000009)'),
  ]);
  assert.strictEqual((await childrenOf(file)).length, 1);
  fs.appendFileSync(
    file,
    JSON.stringify(result('Started session "F" (session_id: local_11111111-0000-0000-0000-000000000010)')) + '\n',
  );
  assert.strictEqual((await childrenOf(file)).length, 2, 'cache must key on size/mtime, not path alone');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
