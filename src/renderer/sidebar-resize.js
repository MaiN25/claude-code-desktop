'use strict';
/*
 * Pane widths: the sidebar and the info panel are resized by dragging their
 * edge, and both give way when the window is too narrow, so the chat column
 * never drops below CHAT_MIN_WIDTH. The dragged widths are kept in prefs.
 */

const PANE_LIMITS = {
  sidebar: { min: 190, max: 520, base: 260 },
  panel: { min: 230, max: 560, base: 300 },
};

/** The narrowest the chat column is allowed to get before the panes give way. */
const CHAT_MIN_WIDTH = 440;

/**
 * Lay out both side panes, shrinking them when the window cannot spare the
 * width they ask for.
 *
 * Widths were clamped only against their own min and max, never against the
 * window: a sidebar dragged to 520 and a panel to 440 left the chat a 210px
 * ribbon in an 1180px window, with the folder chip spilling under the panel.
 * The dragged width stays in prefs and comes back when the window grows; the
 * panel yields first, being the secondary pane.
 */
function layoutPanes() {
  const chrome = [dom.sidebarResizer, dom.panelResizer]
    .reduce((n, el) => n + (el && el.offsetParent ? el.offsetWidth : 0), 0);
  const budget = window.innerWidth - chrome - CHAT_MIN_WIDTH;
  const shown = (name) => !dom.app.classList.contains(`${name}-hidden`);
  let sidebar = shown('sidebar') ? state.sidebarWidth : 0;
  let panel = shown('panel') ? state.panelWidth : 0;
  let over = sidebar + panel - budget;
  if (over > 0) {
    const fromPanel = Math.min(over, Math.max(0, panel - PANE_LIMITS.panel.min));
    panel -= fromPanel;
    over -= fromPanel;
  }
  if (over > 0) sidebar -= Math.min(over, Math.max(0, sidebar - PANE_LIMITS.sidebar.min));
  for (const [element, width] of [[dom.sidebar, sidebar], [dom.panel, panel]]) {
    element.style.flex = `0 0 ${Math.round(width)}px`;
    element.style.width = `${Math.round(width)}px`;
  }
}

function setPaneWidth(which, width, { save = true } = {}) {
  const limits = PANE_LIMITS[which];
  const clamped = Math.round(Math.min(limits.max, Math.max(limits.min, width)));
  state[`${which}Width`] = clamped;
  layoutPanes();
  if (save) bridge.setPrefs({ [`${which}Width`]: clamped });
  return clamped;
}

/**
 * Drag to resize, double-click to reset, arrow keys for fine adjustment.
 * The sidebar grows rightward and the panel leftward, hence the sign flip.
 */
function wireResizer(handle, which) {
  const sign = which === 'sidebar' ? 1 : -1;
  let startX = 0;
  let startWidth = 0;

  const onMove = (e) => setPaneWidth(which, startWidth + sign * (e.clientX - startX), { save: false });
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    document.body.classList.remove('resizing');
    handle.classList.remove('dragging');
    bridge.setPrefs({ [`${which}Width`]: state[`${which}Width`] });
  };

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    startX = e.clientX;
    startWidth = (which === 'sidebar' ? dom.sidebar : dom.panel).getBoundingClientRect().width;
    document.body.classList.add('resizing');
    handle.classList.add('dragging');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  handle.addEventListener('dblclick', () => setPaneWidth(which, PANE_LIMITS[which].base));

  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 24 : 8;
    if (e.key === 'ArrowLeft') setPaneWidth(which, state[`${which}Width`] - sign * step);
    else if (e.key === 'ArrowRight') setPaneWidth(which, state[`${which}Width`] + sign * step);
    else return;
    e.preventDefault();
  });
}
