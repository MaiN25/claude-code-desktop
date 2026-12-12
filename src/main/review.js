'use strict';
/**
 * Helpers for "Review this diff": the file text the reviewer is handed, and a
 * cache so reviewing the same diff again costs nothing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const RADIUS = 40;
const MAX_CHARS = 12_000;
const MAX_CACHED = 200;

/**
 * Numbered lines of `text` around each snippet found in it, merged where they
 * overlap. Snippets not found are skipped; '' when none are found.
 */
function excerptAround(text, snippets, { radius = RADIUS, maxChars = MAX_CHARS } = {}) {
  const lines = String(text).split('\n');
  const ranges = [];
  for (const snippet of snippets || []) {
    const s = String(snippet || '');
    if (!s.trim()) continue;
    const at = text.indexOf(s);
    if (at < 0) continue;
    const first = text.slice(0, at).split('\n').length - 1;
    const last = first + s.split('\n').length - 1;
    ranges.push([Math.max(0, first - radius), Math.min(lines.length - 1, last + radius)]);
  }
  if (!ranges.length) return '';
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [ranges[0]];
  for (const [a, b] of ranges.slice(1)) {
    const top = merged[merged.length - 1];
    if (a <= top[1] + 1) top[1] = Math.max(top[1], b);
    else merged.push([a, b]);
  }
  const width = String(merged[merged.length - 1][1] + 1).length;
  const out = merged
    .map(([a, b]) => lines.slice(a, b + 1).map((l, i) => `${String(a + i + 1).padStart(width)}  ${l}`).join('\n'))
    .join('\n⋯\n');
  return out.length > maxChars ? `${out.slice(0, maxChars)}\n⋯ (cut)` : out;
}

/** The excerpt for a file on disk, or '' when it cannot be read. */
function excerptFor(filePath, cwd, snippets) {
  try {
    const full = path.isAbsolute(filePath) ? filePath : path.resolve(cwd || '.', filePath);
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > 2_000_000) return '';
    return excerptAround(fs.readFileSync(full, 'utf8'), snippets);
  } catch {
    return '';
  }
}

const keyOf = (filePath, diff) => createHash('sha256').update(`${filePath}\0${diff}`).digest('hex');

/** A small on-disk cache of finished reviews, newest kept. */
function reviewCache(file) {
  let entries = null;
  const load = () => {
    if (entries) return entries;
    try {
      entries = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!entries || typeof entries !== 'object') entries = {};
    } catch {
      entries = {};
    }
    return entries;
  };
  return {
    get(filePath, diff) {
      return load()[keyOf(filePath, diff)] || null;
    },
    set(filePath, diff, value) {
      const all = load();
      all[keyOf(filePath, diff)] = { ...value, at: Date.now() };
      const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
      for (const k of keys.slice(MAX_CACHED)) delete all[k];
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
      } catch {
        /* a cache that cannot be saved still works for this run */
      }
    },
  };
}

module.exports = { excerptAround, excerptFor, reviewCache };
