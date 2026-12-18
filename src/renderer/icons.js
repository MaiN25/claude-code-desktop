'use strict';
/*
 * The shared icon set: simple stroked line icons on a 24x24 grid, drawn
 * with currentColor so they follow the text colour. `icon(name, opts)`
 * builds an <svg> element; `iconHtml(name)` returns the same as a string
 * for the few places that build HTML. An unknown name throws.
 *
 * Only DOM use is `document.createElementNS` inside `icon`; the path table
 * is plain data, so the tests need no browser.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.Icons = api;
    root.icon = api.icon;
    root.iconHtml = api.iconHtml;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const NS = 'http://www.w3.org/2000/svg';
  /** A circle as a path, so every icon is paths only. */
  const circle = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

  /** name -> list of path `d` strings. */
  const PATHS = {
    'panel-right': ['M4 5h16v14H4z', 'M15 5v14'],
    'collapse-all': ['M7 4l5 5 5-5', 'M7 20l5-5 5 5'],
    'expand-all': ['M7 9l5-5 5 5', 'M7 15l5 5 5-5'],
    sun: [circle(12, 12, 4), 'M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4'],
    moon: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'],
    monitor: ['M3 4.5h18v12H3z', 'M8 20h8M12 16.5V20'],
    close: ['M6 6l12 12M18 6L6 18'],
    refresh: ['M20 11a8 8 0 0 0-14.5-4.2L4 9', 'M4 4v5h5', 'M4 13a8 8 0 0 0 14.5 4.2L20 15', 'M20 20v-5h-5'],
    reset: ['M4 12a8 8 0 1 1 2.5 5.8', 'M4 5v5h5'],
    plus: ['M12 5v14M5 12h14'],
    folder: ['M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z'],
    tag: ['M20.6 13.4l-7.2 7.2a1.5 1.5 0 0 1-2.1 0L3 12.3V4.5A1.5 1.5 0 0 1 4.5 3h7.8l8.3 8.3a1.5 1.5 0 0 1 0 2.1z', 'M7.5 7.5h.01'],
    'folder-plus': ['M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z', 'M12 11v5M9.5 13.5h5'],
    paperclip: ['M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 7'],
    'chevron-down': ['M6 9l6 6 6-6'],
    'chevron-right': ['M9 6l6 6-6 6'],
    more: [circle(5.5, 12, 0.6), circle(12, 12, 0.6), circle(18.5, 12, 0.6)],
    search: [circle(10.5, 10.5, 6.5), 'M20 20l-4.9-4.9'],
    settings: ['M4 7h10M18 7h2M4 17h2M10 17h10', circle(16, 7, 2), circle(8, 17, 2)],
    branch: ['M7 4v11', circle(7, 18, 2.5), circle(17, 7, 2.5), 'M17 9.5c0 4-10 2.5-10 5.5'],
    'sub-chat': ['M4 5h12v9H9l-3.5 3v-3H4z', 'M16 9h4v9h-1.5v3L15 18h-5v-1.5'],
    stop: ['M6.5 6.5h11v11h-11z'],
    check: ['M5 12.5l4.5 4.5L19 7.5'],
    alert: ['M12 3.5l9.5 16.5h-19z', 'M12 10v4.5M12 17.2v.3'],
    info: [circle(12, 12, 9), 'M12 11v6M12 7.5v.3'],
    lock: ['M5 11h14v9.5H5z', 'M8 11V8a4 4 0 0 1 8 0v3'],
    plug: ['M9 3v5M15 3v5', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v4'],
    puzzle: ['M5 9h3.5a2.5 2.5 0 1 1 5 0H17v3.5a2.5 2.5 0 1 1 0 5V21H5z'],
    key: [circle(8, 15, 4), 'M11 12l9-9M16 7l3 3M14 9l2 2'],
    trash: ['M4 7h16', 'M9 7V4.5h6V7', 'M6 7l1 13h10l1-13', 'M10 11v5M14 11v5'],
    archive: ['M3.5 4.5h17v4h-17z', 'M5 8.5V20h14V8.5', 'M10 12.5h4'],
    send: ['M21 3L10.5 13.5', 'M21 3l-6.5 18-4-7.5L3 9.5z'],
    copy: ['M9 9h11v11H9z', 'M15 9V4H4v11h5'],
    edit: ['M4 20l1-4.5L16.5 4a2.1 2.1 0 0 1 3 3L8 18.5z', 'M14.5 6l3 3'],
    rewind: ['M11 7L4 12l7 5z', 'M20 7l-7 5 7 5z'],
    external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5.5H4.5V6H10'],
  };

  const NAMES = Object.keys(PATHS);

  function pathsOf(name) {
    const d = Object.prototype.hasOwnProperty.call(PATHS, name) ? PATHS[name] : null;
    if (!d) throw new Error(`Unknown icon "${name}". Known icons: ${NAMES.join(', ')}`);
    return d;
  }

  /** An inline <svg> for `name`. Decorative unless `label` is given. */
  function icon(name, { size = 16, label } = {}) {
    const paths = pathsOf(name);
    const svg = document.createElementNS(NS, 'svg');
    const attrs = {
      class: `icon icon-${name}`,
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.75,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    };
    if (label) { attrs.role = 'img'; attrs['aria-label'] = label; }
    else attrs['aria-hidden'] = 'true';
    for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, String(v));
    for (const d of paths) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  /** The same icon as an HTML string (decorative, 16px), for HTML builders. */
  function iconHtml(name) {
    const body = pathsOf(name).map((d) => `<path d="${d}"/>`).join('');
    return `<svg class="icon icon-${name}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  return { icon, iconHtml, NAMES };
});
