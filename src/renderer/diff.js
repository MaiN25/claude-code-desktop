'use strict';
/*
 * Line diffs for file edits, so an Edit call reads as red and green lines
 * rather than two JSON strings to compare by eye.
 *
 * No DOM, so it is testable under node, the same way markdown.js works.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Diff = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** Past this many lines a side, skip the LCS table and show delete-then-add. */
  const MAX_LINES = 1500;

  /**
   * Lines of `before` and `after` as `{ type: 'same'|'del'|'add', text }`,
   * using a longest-common-subsequence walk.
   */
  function lineDiff(before, after) {
    const a = String(before ?? '').split('\n');
    const b = String(after ?? '').split('\n');
    if (a.length > MAX_LINES || b.length > MAX_LINES) {
      return [...a.map((text) => ({ type: 'del', text })), ...b.map((text) => ({ type: 'add', text }))];
    }
    // Trim the shared head and tail first: most edits touch a few lines.
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;

    const x = a.slice(head, a.length - tail);
    const y = b.slice(head, b.length - tail);
    const n = x.length;
    const m = y.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    const middle = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        middle.push({ type: 'same', text: x[i] });
        i += 1;
        j += 1;
      } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
        middle.push({ type: 'del', text: x[i++] });
      } else {
        middle.push({ type: 'add', text: y[j++] });
      }
    }
    while (i < n) middle.push({ type: 'del', text: x[i++] });
    while (j < m) middle.push({ type: 'add', text: y[j++] });

    return [
      ...a.slice(0, head).map((text) => ({ type: 'same', text })),
      ...middle,
      ...a.slice(a.length - tail).map((text) => ({ type: 'same', text })),
    ];
  }

  /**
   * Keep `context` unchanged lines around each change and fold the rest into
   * `{ type: 'gap', count }` markers, like a unified diff's hunks.
   */
  function withContext(lines, context = 3) {
    const keep = new Array(lines.length).fill(false);
    lines.forEach((line, i) => {
      if (line.type === 'same') return;
      for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k += 1) keep[k] = true;
    });
    const out = [];
    let skipped = 0;
    lines.forEach((line, i) => {
      if (keep[i]) {
        if (skipped) out.push({ type: 'gap', count: skipped });
        skipped = 0;
        out.push(line);
      } else {
        skipped += 1;
      }
    });
    if (skipped) out.push({ type: 'gap', count: skipped });
    return out;
  }

  /** `{ added, removed }` line counts for a diff. */
  function stats(lines) {
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      if (line.type === 'add') added += 1;
      else if (line.type === 'del') removed += 1;
    }
    return { added, removed };
  }

  /**
   * The edits a tool call makes, as `[{ before, after }]`, or null when the
   * call is not a file edit. Write shows the whole file as added.
   */
  function editsOf(name, input) {
    if (!input || typeof input !== 'object') return null;
    if (name === 'Edit') return [{ before: input.old_string, after: input.new_string }];
    if (name === 'MultiEdit' && Array.isArray(input.edits)) {
      return input.edits.map((e) => ({ before: e.old_string, after: e.new_string }));
    }
    if (name === 'Write' && typeof input.content === 'string') return [{ before: '', after: input.content, whole: true }];
    return null;
  }

  /**
   * One edit as diff lines with 3 lines of context. A whole-file Write is all
   * additions: there is no "before" to compare.
   */
  function linesOf(edit) {
    if (edit.whole) return String(edit.after).split('\n').map((text) => ({ type: 'add', text }));
    return withContext(lineDiff(edit.before, edit.after), 3);
  }

  /** Unified-diff text for a sub-agent: '+', '-' and ' ' lines, gaps as '@@'. */
  function diffText(edits) {
    return edits
      .map((edit) =>
        linesOf(edit)
          .map((l) => (l.type === 'gap' ? '@@' : `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`))
          .join('\n'),
      )
      .join('\n@@\n');
  }

  /** A turn's tool calls (`[{ name, input }]`) to the edits they made, by file, in order. */
  function editsByFile(items) {
    const byFile = new Map();
    for (const item of items) {
      const edits = editsOf(item.name, item.input);
      if (!edits) continue;
      const file = item.input?.file_path || item.input?.notebook_path || 'a file';
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(...edits);
    }
    return byFile;
  }

  return { lineDiff, withContext, stats, editsOf, linesOf, diffText, editsByFile };
});
