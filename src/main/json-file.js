'use strict';
/**
 * The small JSON files the app keeps: prefs, providers, notes, caches, the
 * process registry.
 *
 * Each was read and written by hand in its own module, and only some wrote
 * safely. A file written in place and cut short (a crash, a full disk, a
 * force-quit) no longer parses, and the next read falls back to empty: lost
 * providers, groups or a process registry. So every write goes to a temp file
 * that is renamed over the old one, which leaves either the old file or the
 * new one, never half of one.
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * The parsed contents of `file`, or `fallback` when it is missing or does not
 * parse. With `moveAsideIfBroken`, a file that exists but does not parse is
 * renamed to `<file>.broken-<time>` first, so the next write cannot replace
 * what is left of it.
 * @param {string} file
 * @param {*} [fallback]
 * @param {{ moveAsideIfBroken?: boolean, log?: Console }} [options]
 */
function readJson(file, fallback = null, { moveAsideIfBroken = false, log = console } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    if (moveAsideIfBroken) {
      const aside = `${file}.broken-${Date.now()}`;
      try {
        fs.renameSync(file, aside);
      } catch {
        /* best effort: it is kept, just not renamed */
      }
      log.error(`[json] could not read ${path.basename(file)} (${err.message}); kept it as ${aside}`);
    }
    return fallback;
  }
}

/**
 * Write `data` as JSON through a temp file and a rename. Throws when it
 * cannot be written; the previous file is then left as it was.
 * @param {string} file
 * @param {*} data
 * @param {{ mode?: number, indent?: number }} [options]  `mode` 0o600 for files that hold secrets
 */
function writeJson(file, data, { mode, indent } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, indent), mode === undefined ? undefined : { mode });
  // writeFileSync sets the mode only when it creates the file; a temp file
  // left by a crash keeps whatever mode it had.
  if (mode !== undefined) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

module.exports = { readJson, writeJson };
