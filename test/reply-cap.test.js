'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { replyBudget, capReply } = require('../src/main/reply-cap');

test('budget is half the room under the threshold, within its bounds', () => {
  assert.equal(replyBudget({ window: 200_000, used: 130_000 }), 15_000);
  assert.equal(replyBudget({ window: 200_000, used: 140_000 }), 10_000);
  assert.equal(replyBudget({ window: 40_000, used: 0 }), 10_000, 'never above 25% of the window');
  assert.equal(replyBudget({ window: 200_000, used: 199_000 }), 2_000, 'never below the floor');
});

test('a large window does not raise the ceiling', () => {
  assert.equal(replyBudget({ window: 1_000_000, used: 0 }), 15_000);
  assert.equal(replyBudget({ window: 200_000, used: 0 }), 15_000);
});

test('a reply within budget is left alone', () => {
  assert.equal(capReply('short', 2_000), null);
  assert.equal(capReply([{ type: 'text', text: 'short' }], 2_000), null);
});

test('a long string is compressed and says so', () => {
  const text = Array.from({ length: 2_000 }, (_, i) => `row ${i} ${'x'.repeat(20)}`).join('\n');
  const out = capReply(text, 2_000);
  assert.ok(out.length < 4_500);
  assert.ok(out.startsWith('row 0 '));
  assert.match(out, /row 1999 /, 'the tail is kept, not only the head');
  assert.match(out, /Compressed reply: .* of [\d,]+ characters kept/);
  assert.match(out, /Do not repeat this call/);
});

test('a lossy cut names the saved full reply', () => {
  const text = 'y'.repeat(20) + '\n' + Array.from({ length: 3_000 }, (_, i) => `line ${i}`).join('\n');
  let saved = null;
  const out = capReply(text, 2_000, (full) => ((saved = full), '/tmp/full.txt'));
  assert.equal(saved, text, 'the whole original is saved');
  assert.match(out, /saved at \/tmp\/full\.txt/);
});

test('block arrays keep non-text blocks and join the text', () => {
  const image = { type: 'image', data: 'abc' };
  const out = capReply([{ type: 'text', text: 'a\n'.repeat(3_000) }, image, { type: 'text', text: 'b\n'.repeat(3_000) }], 2_000);
  assert.ok(Array.isArray(out));
  assert.equal(out.length, 2);
  assert.equal(out[0].type, 'text');
  assert.deepEqual(out[1], image);
});

test('a big reply under budget is only tidied, when that pays', () => {
  const pretty = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `n${i}`, ok: true })) }, null, 2);
  const out = capReply(pretty, 50_000);
  assert.match(out, /Nothing was dropped/);
  assert.ok(out.length < pretty.length * 0.6);
  assert.equal(capReply('z'.repeat(9_000), 50_000), null, 'nothing to tidy: left alone');
  assert.equal(capReply('short', 50_000), null);
});

test('a { content } envelope is kept', () => {
  const out = capReply({ content: [{ type: 'text', text: 'z\n'.repeat(9_000) }], isError: false }, 2_000);
  assert.equal(out.isError, false);
  assert.equal(out.content.length, 1);
});
