'use strict';
/**
 * A small CommonMark subset for assistant output.
 *
 * Safety model: fenced code is lifted out and escaped first, then the whole
 * remaining document is escaped, and only after that are tags introduced. No
 * path exists for model output to inject markup, and links are limited to
 * http(s) so `javascript:` URLs cannot be produced.
 *
 * Loaded as a plain script in the renderer (window.Markdown) and required
 * directly by the tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Markdown = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  }

  /** Inline spans, applied only to already-escaped text. */
  function inlineMarkdown(s) {
    return s
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" rel="noreferrer">$1</a>')
      .replace(/(^|\s)(https?:\/\/[^\s<]+)/g, '$1<a href="$2" rel="noreferrer">$2</a>')
      // A link this app cannot follow — an in-transcript `#local_…` session
      // reference, say — reads better as its own label than as raw syntax.
      .replace(/\[([^\]]+)\]\([^\s)]*\)/g, '$1');
  }

  function renderMarkdown(src) {
    const fences = [];
    let text = String(src ?? '').replace(/```[ \t]*([\w+-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
      fences.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000F${fences.length - 1}\u0000`;
    });

    text = escapeHtml(text);

    const codes = [];
    text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
      codes.push(`<code>${code}</code>`);
      return `\u0000C${codes.length - 1}\u0000`;
    });

    const out = [];
    let paragraph = [];
    let list = null;

    const flushParagraph = () => {
      if (!paragraph.length) return;
      out.push(`<p>${inlineMarkdown(paragraph.join(' '))}</p>`);
      paragraph = [];
    };
    const closeList = () => {
      if (list) {
        out.push(`</${list}>`);
        list = null;
      }
    };

    // A row is a table row only if the line under it is the delimiter, so the
    // block loop needs one line of lookahead.
    const isDelimiter = (line) =>
      typeof line === 'string'
      && /\|/.test(line)
      && /^\s*\|?(\s*:?-{1,}:?\s*\|)*\s*:?-{1,}:?\s*\|?\s*$/.test(line);
    const cellsOf = (line) =>
      line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((c) => c.trim());
    // Alignment goes on a class, not a style attribute: the renderer's CSP
    // allows `style-src 'self'` only, which blocks inline styles outright.
    const alignOf = (cell) => {
      const left = cell.startsWith(':');
      const right = cell.endsWith(':');
      if (left && right) return ' class="ta-c"';
      if (right) return ' class="ta-r"';
      return '';
    };

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i];
      const line = raw.trimEnd();

      if (line.includes('|') && isDelimiter(lines[i + 1])) {
        flushParagraph();
        closeList();
        const aligns = cellsOf(lines[i + 1]).map(alignOf);
        const head = cellsOf(line)
          .map((c, n) => `<th${aligns[n] || ''}>${inlineMarkdown(c)}</th>`)
          .join('');
        const body = [];
        i += 2;
        for (; i < lines.length; i += 1) {
          const row = lines[i].trim();
          if (!row || !row.includes('|')) break;
          body.push(
            `<tr>${cellsOf(row)
              .map((c, n) => `<td${aligns[n] || ''}>${inlineMarkdown(c)}</td>`)
              .join('')}</tr>`,
          );
        }
        i -= 1;
        out.push(`<table><thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table>`);
        continue;
      }

      if (/^\u0000F\d+\u0000$/.test(line.trim())) {
        flushParagraph();
        closeList();
        out.push(line.trim());
        continue;
      }
      if (!line.trim()) {
        flushParagraph();
        closeList();
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        flushParagraph();
        closeList();
        const level = Math.min(heading[1].length, 3);
        out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
        continue;
      }
      if (/^(---+|\*\*\*+)$/.test(line.trim())) {
        flushParagraph();
        closeList();
        out.push('<hr />');
        continue;
      }
      const quote = /^&gt;\s?(.*)$/.exec(line);
      if (quote) {
        flushParagraph();
        closeList();
        out.push(`<blockquote>${inlineMarkdown(quote[1])}</blockquote>`);
        continue;
      }
      const bullet = /^[-*+]\s+(.*)$/.exec(line.trim());
      const numbered = /^\d+[.)]\s+(.*)$/.exec(line.trim());
      if (bullet || numbered) {
        flushParagraph();
        const want = bullet ? 'ul' : 'ol';
        if (list !== want) {
          closeList();
          out.push(`<${want}>`);
          list = want;
        }
        out.push(`<li>${inlineMarkdown((bullet || numbered)[1])}</li>`);
        continue;
      }
      closeList();
      paragraph.push(line.trim());
    }
    flushParagraph();
    closeList();

    return out
      .join('\n')
      .replace(/\u0000C(\d+)\u0000/g, (_m, i) => codes[Number(i)])
      .replace(/\u0000F(\d+)\u0000/g, (_m, i) => fences[Number(i)]);
  }

  return { renderMarkdown, escapeHtml };
});
