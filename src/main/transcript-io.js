'use strict';
/**
 * Low-level reading of Claude Code's transcripts, shared by history, links,
 * archive and the runner.
 *
 * Each of those modules found transcript files, read them line by line and
 * flattened message content in its own copy of the same code, and the copies
 * had started to differ (one built a relative path for an unknown provider).
 * One copy here keeps them reading alike.
 *
 * Layout: `<config>/projects/<project>/<sessionId>.jsonl`, one JSON entry per
 * line, written as the chat goes, so the last line can be half-written.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

/** A message's content as a list of blocks: the CLI stores plain text as a bare string. */
function blocksOf(content) {
  if (Array.isArray(content)) return content;
  if (content === null || content === undefined) return [];
  return [{ type: 'text', text: String(content) }];
}

/**
 * The text of a tool_result's content: a string, or blocks whose text parts
 * are joined by lines. With `images`, an image block shows as "[image]".
 */
function toolResultText(content, { images = false } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b?.type === 'text' ? b.text : images && b?.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Call `fn` with each line of a file, in order, without holding the file in
 * memory. Stops early once `stop()` returns true. A file that is missing or
 * cannot be read gives no lines (or only those read before the error).
 * @param {string} file
 * @param {(line: string) => void} fn
 * @param {{ stop?: () => boolean }} [options]
 */
async function eachLine(file, fn, { stop } = {}) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      fn(line);
      if (stop?.()) break;
    }
  } catch {
    /* unreadable or gone meanwhile: what was read stands */
  } finally {
    reader.close();
    stream.destroy();
  }
}

/**
 * Call `fn` with each JSON entry of a transcript, in order. A line that does
 * not parse (the last one may be half-written) is skipped. `mustInclude`, a
 * string or a predicate on the raw line, rejects lines before parsing them,
 * which is most of the cost when few lines can matter. `stop` is as eachLine's.
 * @param {string} file
 * @param {(entry: object) => void} fn
 * @param {{ mustInclude?: string | ((line: string) => boolean), stop?: () => boolean }} [options]
 */
function eachEntry(file, fn, { mustInclude, stop } = {}) {
  const wanted = typeof mustInclude === 'function' ? mustInclude : mustInclude ? (line) => line.includes(mustInclude) : null;
  return eachLine(file, (line) => {
    if (!line || (wanted && !wanted(line))) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (entry && typeof entry === 'object') fn(entry);
  }, { stop });
}

/**
 * Every transcript in a config folder: sessionId -> file. Only the top level
 * of each project folder; sub-agent transcripts sit in folders below it.
 * @param {string} configDir
 * @returns {Map<string, string>}
 */
function transcriptIndex(configDir) {
  const index = new Map();
  if (!configDir) return index;
  const root = path.join(configDir, 'projects');
  let projects = [];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, project.name));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const sessionId = name.slice(0, -'.jsonl'.length);
      // Session ids are unique; should one repeat, the first folder wins.
      if (!index.has(sessionId)) index.set(sessionId, path.join(root, project.name, name));
    }
  }
  return index;
}

/** configDir -> its last index, so a lookup per chat does not list every folder. */
const indexes = new Map();

/**
 * The transcript file of one session, or null. Answered from the last index
 * of that folder; a session not in it (new since, or moved) lists it again.
 */
function transcriptFile(configDir, sessionId) {
  if (!configDir) return null;
  const known = indexes.get(configDir)?.get(sessionId);
  if (known && fs.existsSync(known)) return known;
  const index = transcriptIndex(configDir);
  indexes.set(configDir, index);
  return index.get(sessionId) || null;
}

module.exports = { blocksOf, toolResultText, eachLine, eachEntry, transcriptIndex, transcriptFile };
