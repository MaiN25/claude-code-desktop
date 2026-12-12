'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { excerptAround, reviewCache } = require('../src/main/review');

const file = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');

test('excerpt shows numbered lines around the snippet', () => {
  const out = excerptAround(file, ['line 100'], { radius: 2 });
  assert.deepEqual(out.split('\n').map((l) => l.trim()), [
    '98  line 98', '99  line 99', '100  line 100', '101  line 101', '102  line 102',
  ]);
});

test('nearby snippets merge; far ones are split by a marker', () => {
  const near = excerptAround(file, ['line 10', 'line 12'], { radius: 1 });
  assert.ok(!near.includes('⋯'));
  const far = excerptAround(file, ['line 10', 'line 150'], { radius: 1 });
  assert.equal(far.split('⋯').length, 2);
});

test('a snippet not in the file gives nothing', () => {
  assert.equal(excerptAround(file, ['not here', '']), '');
});

test('a long excerpt is cut', () => {
  const out = excerptAround(file, ['line 100'], { radius: 100, maxChars: 500 });
  assert.ok(out.length < 520);
  assert.match(out, /cut\)$/);
});

test('the review cache returns what was saved, keyed by file and diff', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-review-'));
  try {
    const store = path.join(dir, 'reviews.json');
    const cache = reviewCache(store);
    assert.equal(cache.get('a.js', '+x'), null);
    cache.set('a.js', '+x', { text: 'Looks right.', costUsd: 0.02 });
    assert.equal(reviewCache(store).get('a.js', '+x').text, 'Looks right.', 'kept on disk');
    assert.equal(cache.get('a.js', '+y'), null);
    assert.equal(cache.get('b.js', '+x'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
