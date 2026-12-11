'use strict';
/**
 * Compressed archive: a chat you are done with, kept at about a third of its
 * size.
 *
 * Every transcript of the chat (each leg a compaction or resume started, and
 * the sub-agent transcripts beside them) is gzipped in place to `<file>.gz`.
 * The original is deleted only after the compressed copy has been read back
 * and its contents hashed equal to the original. A compressed chat is
 * invisible to Claude Code and Claude Desktop (they read `.jsonl` only) until
 * it is restored, which reverses every step.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

const chats = require('./chats');
const sessions = require('./sessions');

function dataDir() {
  if (process.env.CCD_DATA_DIR) return process.env.CCD_DATA_DIR;
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch {
    /* not under Electron */
  }
  return path.join(require('node:os').homedir(), 'Library', 'Application Support', 'Claude Code');
}

const INDEX = () => path.join(dataDir(), 'compressed.json');

function readIndex() {
  try {
    return JSON.parse(fs.readFileSync(INDEX(), 'utf8'));
  } catch {
    return {};
  }
}

function writeIndex(index) {
  const file = INDEX();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(index, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

async function sha256(stream) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/** gzip one file in place, verified, keeping its timestamps. Returns sizes. */
async function gzipFile(src) {
  const dst = `${src}.gz`;
  const tmp = `${dst}.tmp`;
  const stat = fs.statSync(src);
  await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 6 }), fs.createWriteStream(tmp));
  const [want, got] = await Promise.all([
    sha256(fs.createReadStream(src)),
    sha256(fs.createReadStream(tmp).pipe(zlib.createGunzip())),
  ]);
  if (want !== got) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`Compressed copy of ${path.basename(src)} did not match; left it as it was.`);
  }
  fs.renameSync(tmp, dst);
  fs.utimesSync(dst, stat.atime, stat.mtime);
  fs.unlinkSync(src);
  return { before: stat.size, after: fs.statSync(dst).size };
}

/** Reverse of gzipFile. Refuses to overwrite a file that reappeared meanwhile. */
async function gunzipFile(gz) {
  const dst = gz.slice(0, -3);
  if (fs.existsSync(dst)) throw new Error(`${path.basename(dst)} already exists; not overwriting it.`);
  const tmp = `${dst}.tmp`;
  const stat = fs.statSync(gz);
  await pipeline(fs.createReadStream(gz), zlib.createGunzip(), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dst);
  fs.utimesSync(dst, stat.atime, stat.mtime);
  fs.unlinkSync(gz);
}

function walkJsonl(dir) {
  let out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walkJsonl(full));
    else if (e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

/** Every transcript file that belongs to one chat, all legs and sub-agents. */
function filesOf(profileId, sessionId) {
  let legOf = new Map();
  try {
    ({ legOf } = chats.readChats());
  } catch {
    /* no desktop store: just this session */
  }
  const files = [];
  for (const leg of chats.chainLegs(sessionId, legOf)) {
    const main = sessions.transcriptPath(profileId, leg);
    if (!main) continue;
    files.push(main, ...walkJsonl(main.slice(0, -'.jsonl'.length)));
  }
  return [...new Set(files)];
}

/** Compress one chat. `meta` is what the sidebar needs to show it while compressed. */
async function compressChat({ profileId, sessionId, title, cwd, lastModified }) {
  const files = filesOf(profileId, sessionId);
  if (!files.length) throw new Error('No transcript files found for this chat.');
  let before = 0;
  let after = 0;
  const done = [];
  try {
    for (const file of files) {
      const r = await gzipFile(file);
      before += r.before;
      after += r.after;
      done.push(`${file}.gz`);
    }
  } finally {
    // Record whatever was compressed, even after a failure part-way, so it can be restored.
    if (done.length) {
      const index = readIndex();
      const key = `${profileId}:${sessionId}`;
      const prior = index[key]?.files || [];
      index[key] = {
        profileId,
        sessionId,
        title: title || 'Untitled',
        cwd: cwd || null,
        lastModified: lastModified || Date.now(),
        files: [...new Set([...prior, ...done])],
        before: (index[key]?.before || 0) + before,
        after: (index[key]?.after || 0) + after,
        at: Date.now(),
      };
      writeIndex(index);
    }
  }
  return { before, after, files: done.length };
}

/** Restore a compressed chat so Claude Code and the sidebar see it again. */
async function restoreChat(key) {
  const index = readIndex();
  const entry = index[key];
  if (!entry) throw new Error('That chat is not in the compressed archive.');
  const left = [];
  for (const gz of entry.files) {
    if (!fs.existsSync(gz)) continue;
    try {
      await gunzipFile(gz);
    } catch (err) {
      left.push(gz);
      console.error('[archive]', err.message);
    }
  }
  if (left.length) {
    entry.files = left;
    writeIndex(index);
    throw new Error(`${left.length} file(s) could not be restored; they are still compressed.`);
  }
  delete index[key];
  writeIndex(index);
  return entry;
}

const listCompressed = () => Object.entries(readIndex()).map(([key, e]) => ({ key, ...e, files: e.files.length }));

module.exports = { compressChat, restoreChat, listCompressed, gzipFile, gunzipFile, filesOf };
