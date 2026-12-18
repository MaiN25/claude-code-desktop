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
 * Write `text` through a temp file and a rename. Throws when it cannot be
 * written; the previous file is then left as it was.
 * @param {string} file
 * @param {string} text
 * @param {{ mode?: number }} [options]  `mode` 0o600 for files that hold secrets
 */
function writeText(file, text, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
    // writeFileSync sets the mode only when it creates the file; a temp file
    // left by a crash keeps whatever mode it had.
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Write `data` as JSON, as writeText does.
 * @param {string} file
 * @param {*} data
 * @param {{ mode?: number, indent?: number }} [options]
 */
function writeJson(file, data, { mode, indent } = {}) {
  writeText(file, JSON.stringify(data, null, indent), { mode });
}

/**
 * A JSON file this process alone writes, read once and then held in memory.
 * @param {() => string} fileFn  the file's path, asked for at each read and write
 * @param {() => *} fallback  a fresh value for a file that is missing or not `valid`
 * @param {{ valid?: (v: *) => boolean, moveAsideIfBroken?: boolean, mode?: number,
 *   indent?: number, onWriteError?: (err: Error) => void }} [options]
 *   `valid` defaults to any truthy value; `onWriteError` is told when update() cannot write
 * @returns {{ get: () => *, set: (value: *) => *, update: (fn?: (value: *) => *) => * }}
 *   get: the value. set: write `value`, then hold it; throws when it cannot be
 *   written, still holding the old one. update: hold `fn(value)` (or the value
 *   `fn` changed in place, when it returns undefined), then write it; a failed
 *   write goes to `onWriteError` and the value is kept for this run.
 */
function cachedJson(fileFn, fallback, { valid = Boolean, moveAsideIfBroken = false, mode, indent, onWriteError = () => {} } = {}) {
  let value;
  let loaded = false;
  const get = () => {
    if (!loaded) {
      const parsed = readJson(fileFn(), null, { moveAsideIfBroken });
      value = valid(parsed) ? parsed : fallback();
      loaded = true;
    }
    return value;
  };
  const set = (next) => {
    writeJson(fileFn(), next, { mode, indent });
    value = next;
    loaded = true;
    return next;
  };
  const update = (fn) => {
    const current = get();
    const next = fn ? (fn(current) ?? current) : current;
    value = next;
    try {
      writeJson(fileFn(), next, { mode, indent });
    } catch (err) {
      onWriteError(err);
    }
    return next;
  };
  return { get, set, update };
}

module.exports = { readJson, writeJson, writeText, cachedJson };
