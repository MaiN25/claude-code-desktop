'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { quoteMarkdown, insertQuote, sideChatTitle } = require('../src/renderer/selection');

test('a selection quotes as "> " lines followed by a blank line', () => {
  assert.equal(quoteMarkdown('one line'), '> one line\n\n');
  assert.equal(quoteMarkdown('first\nsecond'), '> first\n> second\n\n');
  assert.equal(quoteMarkdown('para one\n\npara two'), '> para one\n>\n> para two\n\n');
  assert.equal(quoteMarkdown('\n\n  indented\r\nnext  \n\n'), '>   indented\n> next\n\n');
  assert.equal(quoteMarkdown('   \n '), '');
  assert.equal(quoteMarkdown(undefined), '');
});

test('the quote goes in at the caret, on a line of its own, with the caret after it', () => {
  const q = '> hi\n\n';
  assert.deepEqual(insertQuote('', 0, 0, q), { value: q, caret: q.length });
  assert.deepEqual(insertQuote('draft', 5, 5, q), { value: 'draft\n\n> hi\n\n', caret: 13 });
  assert.deepEqual(insertQuote('draft\n', 6, 6, q), { value: 'draft\n\n> hi\n\n', caret: 13 });
  assert.deepEqual(insertQuote('a\n\nb', 3, 3, q), { value: 'a\n\n> hi\n\nb', caret: 9 });
  // A selected range in the box is replaced; no caret means the end.
  assert.equal(insertQuote('keep XX tail', 5, 7, q).value, 'keep \n\n> hi\n\n tail');
  assert.deepEqual(insertQuote('end', undefined, undefined, q), { value: 'end\n\n> hi\n\n', caret: 11 });
});

test('a side chat is titled from the first six words of the selection', () => {
  assert.equal(sideChatTitle('Why does the cache miss here'), 'Side chat: Why does the cache miss here');
  assert.equal(sideChatTitle('one two three four five six seven'), 'Side chat: one two three four five six…');
  assert.equal(sideChatTitle('  **bold**\n\n`code` and   more '), 'Side chat: bold code and more');
  assert.equal(sideChatTitle(''), 'Side chat');
  const long = sideChatTitle('a'.repeat(80));
  assert.ok(long.length <= 'Side chat: '.length + 61 && long.endsWith('…'));
});
