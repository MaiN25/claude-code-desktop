'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdown } = require('../src/renderer/markdown.js');

test('escapes raw HTML in prose', () => {
  const html = renderMarkdown('<script>alert(1)</script>');
  assert.ok(!html.includes('<script>'), 'script tag must not survive');
  assert.ok(html.includes('&lt;script&gt;'));
});

test('neutralises an onerror image payload', () => {
  const html = renderMarkdown('look: <img src=x onerror=alert(1)>');
  // The payload stays as visible text: with the angle brackets escaped there is
  // no element for `onerror` to attach to, so the literal word is harmless.
  assert.ok(!/<img/i.test(html), 'img tag must not survive');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'shown as inert text');
});

test('refuses javascript: links', () => {
  const html = renderMarkdown('[click](javascript:alert(1))');
  assert.ok(!html.includes('<a '), 'must not produce an anchor');
  assert.ok(!/javascript:/i.test(html.replace(/&#39;/g, '')) || !html.includes('href'));
});

test('escapes HTML inside fenced code', () => {
  const html = renderMarkdown('```html\n<img src=x onerror=1>\n```');
  assert.ok(html.includes('<pre><code>'), 'keeps the code block');
  assert.ok(!/<img/i.test(html));
  assert.ok(html.includes('&lt;img'));
});

test('escapes HTML inside inline code', () => {
  const html = renderMarkdown('use `<b>x</b>` here');
  assert.ok(html.includes('<code>&lt;b&gt;x&lt;/b&gt;</code>'));
});

test('renders headings, emphasis and strikethrough', () => {
  assert.ok(renderMarkdown('# Title').includes('<h1>Title</h1>'));
  assert.ok(renderMarkdown('### Deep').includes('<h3>Deep</h3>'));
  assert.ok(renderMarkdown('a **bold** b').includes('<strong>bold</strong>'));
  assert.ok(renderMarkdown('a *it* b').includes('<em>it</em>'));
  assert.ok(renderMarkdown('a ~~no~~ b').includes('<del>no</del>'));
});

test('renders both list kinds and closes them', () => {
  const ul = renderMarkdown('- one\n- two');
  assert.ok(ul.includes('<ul>') && ul.includes('</ul>'));
  assert.equal((ul.match(/<li>/g) || []).length, 2);

  const ol = renderMarkdown('1. one\n2. two');
  assert.ok(ol.includes('<ol>') && ol.includes('</ol>'));
});

test('switching list type does not nest unclosed tags', () => {
  const html = renderMarkdown('- a\n\n1. b');
  assert.equal((html.match(/<ul>/g) || []).length, 1);
  assert.equal((html.match(/<\/ul>/g) || []).length, 1);
  assert.equal((html.match(/<ol>/g) || []).length, 1);
  assert.equal((html.match(/<\/ol>/g) || []).length, 1);
});

test('renders blockquotes and rules', () => {
  assert.ok(renderMarkdown('> quoted').includes('<blockquote>quoted</blockquote>'));
  assert.ok(renderMarkdown('---').includes('<hr />'));
});

test('links http(s) targets with rel=noreferrer', () => {
  const md = renderMarkdown('[docs](https://example.com/a)');
  assert.ok(md.includes('href="https://example.com/a"'));
  assert.ok(md.includes('rel="noreferrer"'));

  const auto = renderMarkdown('see https://example.com now');
  assert.ok(auto.includes('<a href="https://example.com"'));
});

test('keeps code fences out of block parsing', () => {
  const html = renderMarkdown('text\n\n```\n# not a heading\n- not a list\n```\n\nmore');
  assert.ok(!html.includes('<h1>'), 'fence content is not parsed as markdown');
  assert.ok(!html.includes('<li>'));
  assert.ok(html.includes('&#39;') === false);
  assert.ok(html.includes('# not a heading'));
});

test('survives empty and nullish input', () => {
  assert.equal(renderMarkdown(''), '');
  assert.equal(renderMarkdown(null), '');
  assert.equal(renderMarkdown(undefined), '');
});

test('multiple fences map back to the right slots in order', () => {
  const html = renderMarkdown('```\nAAA\n```\n\nmid\n\n```\nBBB\n```');
  assert.ok(html.indexOf('AAA') < html.indexOf('mid'));
  assert.ok(html.indexOf('mid') < html.indexOf('BBB'));
});

test('a table renders as a table, not as a paragraph of pipes', () => {
  const html = renderMarkdown('| Check | Answer |\n|---|---:|\n| SSM has it | Yes |');
  assert.match(html, /<table><thead><tr><th>Check<\/th><th class="ta-r">Answer<\/th>/);
  assert.match(html, /<tbody><tr><td>SSM has it<\/td><td class="ta-r">Yes<\/td><\/tr><\/tbody>/);
  // Alignment must never be an inline style: the renderer's CSP forbids them.
  assert.doesNotMatch(html, /style=/);
});

test('a pipe inside a sentence is not a table', () => {
  assert.match(renderMarkdown('stdout | grep x finds it'), /^<p>stdout \| grep x finds it<\/p>$/);
});

test('a table ends where the prose starts again', () => {
  const html = renderMarkdown('| A |\n|---|\n| 1 |\n\nand then prose');
  assert.match(html, /<\/table>/);
  assert.match(html, /<p>and then prose<\/p>/);
});

test('a link this app cannot follow shows its label, not the raw syntax', () => {
  assert.match(renderMarkdown('see [PR 8](#local_66f4adcb) now'), /^<p>see PR 8 now<\/p>$/);
  // Real links still work, and only http(s) ever becomes an anchor.
  assert.match(renderMarkdown('[docs](https://example.com)'), /<a href="https:\/\/example\.com"/);
  assert.doesNotMatch(renderMarkdown('[x](javascript:alert(1))'), /<a /);
});
