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

test('a long string is cut and says so', () => {
  const out = capReply('x'.repeat(10_000), 2_000);
  assert.ok(out.startsWith('x'.repeat(4_000)));
  assert.match(out, /Reply cut to 4,000 of 10,000 characters/);
});

test('block arrays keep their shape and non-text blocks', () => {
  const image = { type: 'image', data: 'abc' };
  const out = capReply([{ type: 'text', text: 'a'.repeat(3_000) }, image, { type: 'text', text: 'b'.repeat(3_000) }], 2_000);
  assert.ok(Array.isArray(out));
  assert.deepEqual(out[1], image);
  assert.equal(out[2].text.slice(0, 1_000), 'b'.repeat(1_000));
  assert.match(out[2].text, /Do not repeat this call/);
});

test('a { content } envelope is kept', () => {
  const out = capReply({ content: [{ type: 'text', text: 'z'.repeat(9_000) }], isError: false }, 2_000);
  assert.equal(out.isError, false);
  assert.equal(out.content.length, 1);
});
