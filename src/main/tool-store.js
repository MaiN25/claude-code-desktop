'use strict';
/**
 * Full copies of tool replies that were compressed, so nothing is lost: the
 * shortened reply names the file, and Claude can Grep or Read it with an
 * offset instead of repeating the call. Files stay on this Mac, readable by
 * this user only, and are swept after a week or past a size cap.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_BYTES = 200 * 1024 * 1024;

const dirOf = (root) => path.join(root, 'tool-output');

/**
 * Where the copies live: a path with no spaces. Claude reads them back with
 * shell commands too, and a path like "Application Support" pushes it into
 * quoting or a variable, which Claude Code cannot vet as read-only, so it
 * asks permission. CCD_DATA_DIR (tests) wins.
 */
function root() {
  return process.env.CCD_DATA_DIR || path.join(os.homedir(), 'Library', 'Caches', 'ClaudeCodeDesktop');
}

/** The folder, created if needed (Claude Code expects an added directory to exist). */
function ensureDir(dataDir) {
  const dir = dirOf(dataDir);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* save() will report it */
  }
  return dir;
}

let savesSinceSweep = 0;

/** Save `text`; returns its path, or null when it cannot be written. */
function save(dataDir, text, { tool = 'tool' } = {}) {
  // A long session must not grow the folder past its cap before next launch.
  if (++savesSinceSweep >= 50) {
    savesSinceSweep = 0;
    sweep(dataDir);
  }
  try {
    const dir = dirOf(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const safe = String(tool).replace(/[^\w.-]+/g, '_').slice(0, 60);
    const file = path.join(dir, `${safe}-${hash}.txt`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, text, { mode: 0o600 });
    else fs.utimesSync(file, new Date(), new Date());
    return file;
  } catch {
    return null;
  }
}

/** Remove copies older than a week, then the oldest until under the size cap. */
function sweep(dataDir, { maxAgeMs = MAX_AGE_MS, maxBytes = MAX_BYTES, now = Date.now() } = {}) {
  const dir = dirOf(dataDir);
  let files;
  try {
    files = fs.readdirSync(dir)
      .filter((n) => n.endsWith('.txt'))
      .map((n) => {
        const file = path.join(dir, n);
        const st = fs.statSync(file);
        return { file, mtime: st.mtimeMs, size: st.size };
      });
  } catch {
    return 0;
  }
  let removed = 0;
  const rm = (f) => {
    try {
      fs.unlinkSync(f.file);
      removed += 1;
    } catch {
      /* gone already */
    }
  };
  const fresh = [];
  for (const f of files) (now - f.mtime > maxAgeMs ? rm(f) : fresh.push(f));
  fresh.sort((a, b) => b.mtime - a.mtime);
  let total = 0;
  for (const f of fresh) {
    total += f.size;
    if (total > maxBytes) rm(f);
  }
  return removed;
}

module.exports = { save, sweep, dirOf, ensureDir, root };
