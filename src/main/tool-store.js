'use strict';
/**
 * Full copies of tool replies that were compressed, so nothing is lost: the
 * shortened reply names the file, and Claude can Grep or Read it with an
 * offset instead of repeating the call. Files stay on this computer, readable by
 * this user only, and are swept after a week or past a size cap.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_BYTES = 200 * 1024 * 1024;

const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SWEPT = /\.(txt|png|jpg|gif|webp)$/;

const dirOf = (root) => path.join(root, 'tool-output');

/**
 * Where the copies live: a path with no spaces. Claude reads them back with
 * shell commands too, and a path like "Application Support" pushes it into
 * quoting or a variable, which Claude Code cannot vet as read-only, so it
 * asks permission. CCD_DATA_DIR (tests) wins.
 */
function root() {
  return process.env.CCD_DATA_DIR || require('./platform').cacheRoot();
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

/**
 * Save a pasted image (Uint8Array or ArrayBuffer) as pasted-<time>.<ext> in the
 * same folder, readable by this user only; the sweep removes it with the rest.
 * Returns the path, or throws a short error for a bad type or size.
 */
let lastStamp = 0;
function saveImage(dataDir, bytes, mime, { now = Date.now() } = {}) {
  const ext = IMAGE_EXT[mime];
  if (!ext) throw new Error('Only PNG, JPEG, GIF or WebP images can be pasted.');
  const data = bytes instanceof ArrayBuffer ? Buffer.from(bytes) : ArrayBuffer.isView(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  if (!data || !data.length) throw new Error('The pasted image is empty.');
  if (data.length > MAX_IMAGE_BYTES) throw new Error('The pasted image is larger than 20 MB.');
  const dir = dirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  lastStamp = Math.max(now, lastStamp + 1); // two pastes in one millisecond must not collide
  const file = path.join(dir, `pasted-${lastStamp}.${ext}`);
  fs.writeFileSync(file, data, { mode: 0o600 });
  return file;
}

/** Remove copies older than a week, then the oldest until under the size cap. */
function sweep(dataDir, { maxAgeMs = MAX_AGE_MS, maxBytes = MAX_BYTES, now = Date.now() } = {}) {
  const dir = dirOf(dataDir);
  let files;
  try {
    files = fs.readdirSync(dir)
      .filter((n) => SWEPT.test(n))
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

module.exports = { save, saveImage, IMAGE_EXT, MAX_IMAGE_BYTES, sweep, dirOf, ensureDir, root };
