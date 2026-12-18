'use strict';
/* user-images.js, and the image parts replay and buildMessage take from it. */
const test = require('node:test');
const assert = require('node:assert/strict');

const { imagePart, imageParts, limitImageData } = require('../src/main/user-images');
const { normalize } = require('../src/main/session-replay');

const PNG = 'iVBORw0KGgo=';
const block = (media_type, data = PNG, type = 'base64') => ({ type: 'image', source: { type, media_type, data } });

test('only png, jpeg, gif and webp base64 blocks are picked out', () => {
  for (const t of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) assert.equal(imagePart(block(t)).mediaType, t);
  assert.equal(imagePart(block('image/svg+xml')), null);
  assert.equal(imagePart(block('text/html')), null);
  assert.equal(imagePart(block('image/png', PNG, 'url')), null);
  assert.equal(imagePart({ type: 'text', text: 'x' }), null);
});

test('data that is not plain base64 is dropped, so it cannot break out of a data: URL', () => {
  assert.equal(imagePart(block('image/png', 'abc"onerror="x')), null);
  assert.equal(imagePart(block('image/png', 'abc;base64,def')), null);
  assert.equal(imagePart(block('image/png', '')), null);
  assert.equal(imagePart(block('image/png', 5)), null);
});

test('bytes is the decoded size', () => {
  assert.equal(imagePart(block('image/png', PNG)).bytes, 8);
});

test('the budget keeps the newest messages\' pictures and nulls older ones, keeping their size', () => {
  const mk = (n) => ({ role: 'user', parts: [imagePart(block('image/png', 'A'.repeat(n)))] });
  const turns = limitImageData([mk(40), mk(40), mk(40)], 100);
  assert.deepEqual(turns.map((t) => t.parts[0].data !== null), [false, true, true]);
  assert.ok(turns[0].parts[0].bytes > 0);
});

test('imageParts keeps block order and ignores other blocks', () => {
  const parts = imageParts([{ type: 'text', text: 'hi' }, block('image/png'), block('image/gif'), null]);
  assert.deepEqual(parts.map((p) => p.mediaType), ['image/png', 'image/gif']);
  assert.deepEqual(imageParts(undefined), []);
});

test('a replayed user message lists its images before its words; an image-only one still shows', () => {
  const turns = normalize([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: [block('image/png'), { type: 'text', text: 'what is this?' }] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: [block('image/jpeg')] } },
  ]);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].parts.map((p) => p.kind), ['image', 'text']);
  assert.equal(turns[0].text, 'what is this?');
  assert.deepEqual(turns[1].parts.map((p) => p.kind), ['image']);
  assert.equal(turns[1].text, '');
});

test('meta entries and tool-result envelopes get no image parts, and an empty meta turn is not pushed', () => {
  const turns = normalize([
    { type: 'user', isMeta: true, uuid: 'm1', message: { role: 'user', content: [block('image/png')] } },
    { type: 'user', uuid: 't1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }, block('image/png')] } },
  ]);
  assert.equal(turns.filter((t) => t.role === 'user' || t.role === 'meta').length, 0);
});

test('a long replay stays inside the image budget', () => {
  const big = 'A'.repeat(12 * 1024 * 1024);
  const turns = normalize([1, 2, 3].map((i) => ({ type: 'user', uuid: `u${i}`, message: { role: 'user', content: [block('image/png', big)] } })));
  assert.deepEqual(turns.map((t) => t.parts[0].data !== null), [false, false, true]);
});
