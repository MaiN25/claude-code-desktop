'use strict';
/**
 * Keep a folder a mirror of another's top-level entries without touching
 * anything the app did not put there.
 *
 * setup-sync.js copies skills, agents, commands and output styles from
 * ~/.claude into a provider's folder, where you may also keep entries of your
 * own. A plain copy would never remove what you deleted from ~/.claude; a
 * plain replace would remove your own. So the caller keeps the names this
 * copied last time and passes them back: only those can go. Copying is also
 * skipped when the source has not changed, which a signature of names, sizes
 * and times tells without reading any file.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** A plain entry name, never a path: the list of names sits in a folder other tools write to. */
const plainName = (name) => typeof name === 'string' && name && name === path.basename(name) && name !== '.' && name !== '..';

/** Names, sizes and times of everything under a folder: changes when anything in it does. */
function signatureOf(dir) {
  const lines = [];
  const walk = (at, rel, depth) => {
    let names;
    try {
      names = fs.readdirSync(at).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (!rel && name.startsWith('.')) continue;
      const full = path.join(at, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      const r = rel ? `${rel}/${name}` : name;
      lines.push(`${r}:${st.isDirectory() ? 'd' : st.size}:${Math.round(st.mtimeMs)}`);
      if (st.isDirectory() && depth < 12) walk(full, r, depth + 1);
    }
  };
  walk(dir, '', 0);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Whether every entry copied last time (`previous`) is still in `dst`. */
const stillThere = (dst, previous) => previous.every((n) => !plainName(n) || fs.existsSync(path.join(dst, n)));

/** Whether a source entry can be read through any link: a dangling link is skipped, not fatal. */
const readable = (file) => {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
};

/**
 * Make `dst` hold `src`'s top-level entries: copy each, and remove the ones
 * copied before (`previous`) that `src` no longer has. Hidden top-level
 * entries (.trash) stay behind. Links are copied as what they point at (a
 * link needs privileges on Windows). Throws when a copy fails.
 * @returns {string[]} the names now copied, to pass back as `previous` next time
 */
function mirrorDir(src, dst, previous) {
  const names = fs.existsSync(src) ? fs.readdirSync(src).filter((n) => !n.startsWith('.')) : [];
  for (const name of previous) {
    if (plainName(name) && !names.includes(name)) fs.rmSync(path.join(dst, name), { recursive: true, force: true });
  }
  if (names.length) fs.mkdirSync(dst, { recursive: true });
  for (const name of names) fs.cpSync(path.join(src, name), path.join(dst, name), { recursive: true, force: true, dereference: true, filter: readable });
  return names;
}

module.exports = { signatureOf, stillThere, mirrorDir };
