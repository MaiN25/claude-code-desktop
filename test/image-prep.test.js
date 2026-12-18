'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fitSize, estimateTokens, smallest, describe, hasAlpha } = require('../src/main/image-prep');

test('fitSize caps the long edge and the pixel count, keeps the ratio, never upscales', () => {
  assert.deepEqual(fitSize(800, 600), { width: 800, height: 600 });
  const retina = fitSize(3024, 1964);
  assert.ok(Math.max(retina.width, retina.height) <= 1568);
  assert.ok(retina.width * retina.height <= 1_150_000);
  assert.ok(Math.abs(retina.width / retina.height - 3024 / 1964) < 0.01);
  const tall = fitSize(1000, 4000);
  assert.ok(tall.height <= 1568 && tall.width * tall.height <= 1_150_000);
  const square = fitSize(1568, 1568); // under the edge cap, over the pixel cap
  assert.ok(square.width * square.height <= 1_150_000);
});

test('estimateTokens is width x height / 750', () => {
  assert.equal(estimateTokens(1500, 1000), 2000);
});

test('smallest picks the shortest candidate', () => {
  const pick = smallest([{ data: Buffer.alloc(9), mediaType: 'a' }, { data: Buffer.alloc(3), mediaType: 'b' }]);
  assert.equal(pick.mediaType, 'b');
});

test('describe shows the resize and the token estimate', () => {
  assert.equal(describe({ width: 3024, height: 1964, outWidth: 1500, outHeight: 1000 }), '3024×1964 → 1500×1000, ~2,000 tokens');
  assert.equal(describe({ width: 150, height: 100, outWidth: 150, outHeight: 100 }), '150×100, ~20 tokens');
});

test('hasAlpha sees any transparent pixel in a BGRA bitmap', () => {
  assert.equal(hasAlpha(Buffer.from([1, 2, 3, 255, 4, 5, 6, 255])), false);
  assert.equal(hasAlpha(Buffer.from([1, 2, 3, 255, 4, 5, 6, 0])), true);
});
