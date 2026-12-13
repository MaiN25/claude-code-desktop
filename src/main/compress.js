'use strict';
/**
 * Type-aware compression for tool replies that are too big for the context.
 *
 * Cutting a reply at a character count keeps whatever came first and drops
 * the rest, often the part that mattered: the error at the end of a log, the
 * paging cursor at the end of a JSON reply. This shrinks by kind instead:
 *
 *  - JSON: minified; uniform arrays of objects become a column table; long
 *    arrays keep their head, tail and any rows that mention an error; long
 *    strings are shortened.
 *  - Logs: runs of the same line, and lines that differ only in numbers or
 *    ids, collapse to one with a count; error lines and their stack frames
 *    are always kept.
 *  - Search results (path:line: text): a few matches per file, with counts.
 *  - Line tables (TOON and the like): header, first and last rows, error rows.
 *  - Anything else: head and tail at line boundaries.
 *
 * Steps run from least to most lossy and stop as soon as the text fits.
 * `lossy` says whether anything beyond whitespace and exact repeats was dropped.
 */

const IMPORTANT = /\b(error|errors|fail(ed|ure)?|exception|fatal|panic|critical|denied|refused|traceback|timed? ?out)\b/i;
const STACK = /^\s+(at |File "|\.\.\. \d+ more)|^\s*Caused by:/;
const LOG_LINE = /^\s*(\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d|\[?\d\d:\d\d:\d\d|\[?(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b)/i;
// path:line: with a '/' or '.' in the path, so a log's 10:00:00 is not taken for one.
const SEARCH_LINE = /^[^\s:]*[/.][^\s:]*:\d+[:-]/;
const TABLE_HEAD = /^\s*[\w.-]*\[\d+\]\{[^}]*\}:\s*$/;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const NOTE_ROOM = 400;

/* ------------------------------- helpers ------------------------------- */

// Pattern tests look at the start of a line only: a 100k-character line must
// not cost seconds of regex time on the app's main process.
const HEAD = 300;
const head = (line) => (line.length > HEAD ? line.slice(0, HEAD) : line);

function clean(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(ANSI, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** Collapse runs of identical lines: 'line  (×N)'. No information is lost. */
function collapseRepeats(lines) {
  const out = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j += 1;
    // A run of blank lines becomes one.
    out.push(j - i > 1 && lines[i].trim() ? `${lines[i]}  (×${j - i})` : lines[i]);
    i = j;
  }
  return out;
}

/** Head and tail at line boundaries, keeping important lines from the middle. */
function headTail(lines, limit) {
  const join = (arr) => arr.join('\n');
  if (join(lines).length <= limit) return join(lines);
  const headBudget = Math.floor(limit * 0.7);
  const tailBudget = Math.floor(limit * 0.2);
  const midBudget = limit - headBudget - tailBudget;

  const top = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length && used + lines[i].length + 1 <= headBudget; i += 1) {
    top.push(lines[i]);
    used += lines[i].length + 1;
  }
  if (!top.length && lines.length) {
    top.push(`${lines[0].slice(0, headBudget)}…`);
    i = 1;
  }
  const tail = [];
  used = 0;
  let k = lines.length - 1;
  for (; k >= i && used + lines[k].length + 1 <= tailBudget; k -= 1) {
    tail.unshift(lines[k]);
    used += lines[k].length + 1;
  }
  const mid = [];
  used = 0;
  for (let m = i; m <= k; m += 1) {
    if (!IMPORTANT.test(head(lines[m]))) continue;
    const line = lines[m].length > 300 ? `${lines[m].slice(0, 300)}…` : lines[m];
    if (used + line.length + 1 > midBudget) break;
    mid.push(line);
    used += line.length + 1;
  }
  const dropped = k - i + 1 - mid.length;
  const parts = [...top];
  const plural = dropped === 1 ? '' : 's';
  if (mid.length) parts.push(`⋯ ${dropped} line${plural} omitted; the error lines among them follow ⋯`, ...mid, '⋯');
  else if (dropped > 0) parts.push(`⋯ ${dropped} line${plural} omitted ⋯`);
  return join([...parts, ...tail]);
}

/* --------------------------------- JSON --------------------------------- */

/**
 * Parsed JSON, or undefined. Text with integers longer than 15 digits is left
 * as text: parsing would round them, and a changed id is worse than none.
 */
function tryJson(text) {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return undefined;
  if (/[:[,]\s*-?\d{16,}/.test(t)) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

/**
 * An array of objects sharing most keys becomes { columns, rows }: keys stop
 * repeating. `strict` asks for every row to have every key, so a missing key
 * and an explicit null are never confused when nothing may be lost.
 */
function asTable(arr, strict = false) {
  if (arr.length < 3 || !arr.every(isPlainObject)) return null;
  const columns = [];
  const seen = new Set();
  for (const row of arr) for (const key of Object.keys(row)) if (!seen.has(key)) (seen.add(key), columns.push(key));
  if (columns.length > 40) return null;
  const filled = arr.reduce((n, row) => n + Object.keys(row).length, 0) / (arr.length * columns.length);
  if (filled < (strict ? 1 : 0.6)) return null;
  return { columns, rows: arr.map((row) => columns.map((c) => (c in row ? row[c] : null))) };
}

/** Shrink a JSON value at one level of strictness. */
function shrinkValue(value, level, depth = 0) {
  if (typeof value === 'string') {
    return value.length > level.str ? `${value.slice(0, level.str)}…(+${value.length - level.str} chars)` : value;
  }
  if (Array.isArray(value)) {
    let items = value;
    let note = null;
    if (items.length > level.head + level.tail) {
      const middle = items.slice(level.head, items.length - level.tail);
      const important = middle.filter((v) => IMPORTANT.test(typeof v === 'string' ? v : JSON.stringify(v))).slice(0, level.keep);
      const omitted = middle.length - important.length;
      items = [...items.slice(0, level.head), ...important, ...items.slice(items.length - level.tail)];
      note = `… ${omitted} more item${omitted === 1 ? '' : 's'} omitted (${value.length} in all)`;
    }
    const table = level.table ? asTable(items, level.strict) : null;
    if (table) {
      const shrunk = {
        columns: table.columns,
        rows: table.rows.map((r) => r.map((cell) => shrinkValue(cell, level, depth + 2))),
      };
      if (note) shrunk.omitted = note;
      return shrunk;
    }
    const out = items.map((v) => shrinkValue(v, level, depth + 1));
    if (note) out.splice(level.head, 0, note);
    return out;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = shrinkValue(v, level, depth + 1);
    return out;
  }
  return value;
}

const JSON_LEVELS = [
  { head: Infinity, tail: 0, keep: 0, str: Infinity, table: true, strict: true },
  { head: 30, tail: 5, keep: 10, str: 1000, table: true },
  { head: 15, tail: 3, keep: 6, str: 400, table: true },
  { head: 8, tail: 2, keep: 4, str: 200, table: true },
  { head: 4, tail: 1, keep: 2, str: 100, table: true },
  { head: 2, tail: 1, keep: 1, str: 60, table: true },
];

function compressJson(value, limit) {
  for (const [i, level] of JSON_LEVELS.entries()) {
    const text = JSON.stringify(shrinkValue(value, level));
    if (text.length <= limit) return { text, lossy: i > 0 };
  }
  return null;
}

/* ------------------------------ line kinds ------------------------------ */

function kindOf(lines) {
  const nonEmpty = lines.filter((l) => l.trim());
  if (!nonEmpty.length) return 'text';
  const share = (re) => nonEmpty.filter((l) => re.test(head(l))).length / nonEmpty.length;
  if (nonEmpty.some((l) => TABLE_HEAD.test(head(l)))) return 'table';
  if (share(SEARCH_LINE) >= 0.5) return 'search';
  if (share(LOG_LINE) >= 0.3) return 'log';
  return 'text';
}

/** Lines that differ only in numbers, hex or ids share one template. */
const template = (line) => head(line)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
  .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
  .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
  .replace(/\d+(\.\d+)?/g, '#');

/** Keeps up to `perTemplate` sample lines of each pattern, so the variety still shows. */
function compressLog(lines, perTemplate = 1) {
  const counts = new Map();
  for (const line of lines) {
    const t = template(line);
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const shown = new Map();
  const out = [];
  let keepStack = false;
  for (const line of lines) {
    if (IMPORTANT.test(head(line)) && !STACK.test(head(line))) {
      out.push(line);
      keepStack = true;
      continue;
    }
    if (keepStack && STACK.test(head(line))) {
      out.push(line);
      continue;
    }
    keepStack = false;
    const t = template(line);
    const seen = shown.get(t) || 0;
    if (seen >= perTemplate) continue;
    shown.set(t, seen + 1);
    const rest = counts.get(t) - perTemplate;
    out.push(seen === perTemplate - 1 && rest > 0 ? `${line}  (+${rest} similar)` : line);
  }
  return out;
}

function compressSearch(lines, perFile) {
  const order = [];
  const byFile = new Map();
  const other = [];
  for (const line of lines) {
    const m = /^([^\s:]*[/.][^\s:]*):\d+[:-]/.exec(head(line));
    if (!m) {
      if (line.trim()) other.push(line);
      continue;
    }
    if (!byFile.has(m[1])) (byFile.set(m[1], []), order.push(m[1]));
    byFile.get(m[1]).push(line);
  }
  const out = [];
  for (const file of order) {
    const hits = byFile.get(file);
    out.push(...hits.slice(0, perFile));
    if (hits.length > perFile) out.push(`${file}: (+${hits.length - perFile} more matches)`);
  }
  return [...out, ...other];
}

function compressTable(lines, headRows, tailRows) {
  const out = [];
  let rows = [];
  const flush = () => {
    if (rows.length > headRows + tailRows) {
      const middle = rows.slice(headRows, rows.length - tailRows);
      const important = middle.filter((r) => IMPORTANT.test(head(r))).slice(0, headRows);
      out.push(...rows.slice(0, headRows), ...important);
      out.push(`  ⋯ ${middle.length - important.length} more rows`);
      out.push(...rows.slice(rows.length - tailRows));
    } else out.push(...rows);
    rows = [];
  };
  for (const line of lines) {
    if (TABLE_HEAD.test(head(line)) || !/^\s/.test(line)) {
      flush();
      out.push(line);
    } else rows.push(line);
  }
  flush();
  return out;
}

/* --------------------------------- main --------------------------------- */

/**
 * Fit `text` into `limit` characters.
 * @returns {{ text: string, lossy: boolean, kind: string }}
 */
function compressText(input, limit) {
  const original = String(input ?? '');
  if (original.length <= limit) return { text: original, lossy: false, kind: 'none' };
  const text = clean(original);

  const json = tryJson(text);
  if (json !== undefined) {
    const r = compressJson(json, limit);
    if (r) return { ...r, kind: 'json' };
    return { text: headTail(JSON.stringify(json, null, 1).split('\n'), limit), lossy: true, kind: 'json' };
  }

  let lines = collapseRepeats(text.split('\n'));
  const kind = kindOf(lines);
  if (lines.join('\n').length <= limit) return { text: lines.join('\n'), lossy: false, kind };

  if (kind === 'log') {
    for (const per of [5, 3, 2, 1]) {
      const next = compressLog(lines, per);
      if (next.join('\n').length <= limit) return { text: next.join('\n'), lossy: true, kind };
      if (per === 1) lines = next;
    }
  }
  else if (kind === 'search') {
    for (const perFile of [10, 5, 3, 1]) {
      const next = compressSearch(lines, perFile);
      if (next.join('\n').length <= limit) return { text: next.join('\n'), lossy: true, kind };
      if (perFile === 1) lines = next;
    }
  } else if (kind === 'table') {
    for (const [rowsHead, rowsTail] of [[40, 10], [20, 5], [10, 3], [5, 2]]) {
      const next = compressTable(lines, rowsHead, rowsTail);
      if (next.join('\n').length <= limit) return { text: next.join('\n'), lossy: true, kind };
      if (rowsHead === 5) lines = next;
    }
  }
  return { text: headTail(lines, limit), lossy: true, kind };
}

/* ---------------------------- searchable copy ---------------------------- */

const RECORD_MAX = 4_000;

function flatten(value, at, out) {
  const label = at || '$';
  if (value === null || typeof value !== 'object') {
    out.push(`${label}: ${JSON.stringify(value)}`);
    return;
  }
  const whole = JSON.stringify(value);
  if (Array.isArray(value)) {
    if (whole.length <= RECORD_MAX && value.every((v) => v === null || typeof v !== 'object')) {
      out.push(`${label}: ${whole}`);
      return;
    }
    value.forEach((item, i) => {
      const s = JSON.stringify(item);
      if (item !== null && typeof item === 'object' && s.length <= RECORD_MAX) out.push(`${at}[${i}]: ${s}`);
      else flatten(item, `${at}[${i}]`, out);
    });
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    const child = at ? `${at}.${k}` : k;
    const s = JSON.stringify(v);
    // Lists of objects always become records, however short.
    const records = Array.isArray(v) && v.some((x) => x !== null && typeof x === 'object');
    if (v === null || typeof v !== 'object' || (s.length <= 300 && !records)) out.push(`${child}: ${s}`);
    else flatten(v, child, out);
  }
}

/**
 * The full reply as it is saved for Claude to search. JSON becomes one record
 * per line, each led by its path (`issues[777]: {...}`), so one Grep for an id
 * returns the whole record instead of a lone `"key": ...` line. Other text,
 * and JSON with ids too long to parse safely, is saved as it came.
 */
function searchableCopy(input) {
  const text = clean(input);
  const json = tryJson(text);
  if (json === undefined) return { text: String(input), records: false };
  const out = [];
  flatten(json, '', out);
  return { text: out.join('\n'), records: true };
}

/**
 * The lossless steps only: whitespace, exact repeats, minified JSON with
 * uniform arrays as tables. Worth doing to any big reply, even one that fits.
 */
function tidyText(input) {
  const text = clean(input);
  const json = tryJson(text);
  if (json !== undefined) return { text: JSON.stringify(shrinkValue(json, JSON_LEVELS[0])), kind: 'json' };
  const lines = collapseRepeats(text.split('\n'));
  return { text: lines.join('\n'), kind: kindOf(lines) };
}

module.exports = { compressText, tidyText, searchableCopy, NOTE_ROOM, _internal: { clean, collapseRepeats, headTail, asTable, kindOf, template, compressLog, compressSearch, compressTable, compressJson } };
