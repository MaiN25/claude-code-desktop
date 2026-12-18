'use strict';
/* The shared icon set: every name draws something, unknown names fail loudly. */
const test = require('node:test');
const assert = require('node:assert/strict');
const Icons = require('../src/renderer/icons');

/** A minimal fake of the bits of document icons.js uses. */
function fakeDocument() {
  const el = (tag) => ({
    tag, attrs: {}, children: [],
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(c) { this.children.push(c); },
  });
  return { createElementNS: (_ns, tag) => el(tag) };
}

test('every icon is an svg with at least one path', () => {
  global.document = fakeDocument();
  try {
    assert.ok(Icons.NAMES.length >= 34);
    for (const name of Icons.NAMES) {
      const svg = Icons.icon(name);
      assert.equal(svg.tag, 'svg', name);
      assert.ok(svg.children.length >= 1 && svg.children.every((p) => p.tag === 'path' && p.attrs.d), name);
      assert.equal(svg.attrs.viewBox, '0 0 24 24');
      assert.equal(svg.attrs.stroke, 'currentColor');
      assert.equal(svg.attrs['aria-hidden'], 'true');
      assert.match(Icons.iconHtml(name), /^<svg .*<path d="/);
    }
  } finally { delete global.document; }
});

test('size and label are applied', () => {
  global.document = fakeDocument();
  try {
    const svg = Icons.icon('close', { size: 20, label: 'Close' });
    assert.equal(svg.attrs.width, '20');
    assert.equal(svg.attrs.role, 'img');
    assert.equal(svg.attrs['aria-label'], 'Close');
    assert.equal(svg.attrs['aria-hidden'], undefined);
  } finally { delete global.document; }
});

test('an unknown name throws a clear error', () => {
  assert.throws(() => Icons.iconHtml('nope'), /Unknown icon "nope"/);
  assert.throws(() => Icons.iconHtml('constructor'), /Unknown icon/);
});
