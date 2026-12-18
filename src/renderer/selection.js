'use strict';
/*
 * The toolbar over text selected in a message: Quote it into the composer, or
 * branch from that message, a copy of the chat up to it with the quote in its box.
 *
 * The quoting and titling at the top have no DOM, so the tests require this
 * file directly; the page gets them as `window.QuoteText`. The toolbar below
 * only wires up when there is a document.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QuoteText = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** "> " on each line, then a blank line. Empty for a selection of only whitespace. */
  function quoteMarkdown(text) {
    const body = String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/ /g, ' ')
      .replace(/^\s*\n/, '')
      .replace(/\s+$/, '');
    if (!body.trim()) return '';
    return body.split('\n').map((line) => (line.trim() ? `> ${line}` : '>')).join('\n') + '\n\n';
  }

  /**
   * Put `quote` into `value` in place of [start, end). It starts on a line of
   * its own, after a blank line when there is text above. Returns the new
   * value and the caret, which lands after the quote.
   */
  function insertQuote(value, start, end, quote) {
    value = String(value || '');
    const s = Number.isInteger(start) ? Math.max(0, Math.min(start, value.length)) : value.length;
    const e = Number.isInteger(end) ? Math.max(s, Math.min(end, value.length)) : s;
    const before = value.slice(0, s);
    const after = value.slice(e);
    let lead = '';
    if (before && !before.endsWith('\n\n')) lead = before.endsWith('\n') ? '\n' : '\n\n';
    const next = before + lead + quote + after;
    return { value: next, caret: before.length + lead.length + quote.length };
  }

  /** "Branch: first six words of it…" */
  function sideChatTitle(text, words = 6) {
    const all = String(text || '')
      .replace(/[>#*_`~]+/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    let head = all.slice(0, words).join(' ');
    let cut = all.length > words;
    if (head.length > 60) {
      head = head.slice(0, 60).replace(/\s+\S*$/, '') || head.slice(0, 60);
      cut = true;
    }
    return head ? `Branch: ${head}${cut ? '…' : ''}` : 'Branch';
  }

  return { quoteMarkdown, insertQuote, sideChatTitle };
});

/* ------------------------------ the toolbar ------------------------------ */

const BUBBLE_SELECTOR = '.bubble-user, .bubble-assistant';
const selectionBar = { root: null, quote: null, side: null, text: '', turn: null };

const elementOf = (n) => (n && n.nodeType === 1 ? n : n?.parentElement || null);

/**
 * The selection when it lies inside one message bubble in the transcript:
 * its text and the turn holding it. A triple-click that runs on to the start
 * of the next block still counts, as long as it adds no text.
 */
function messageSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const bubble = elementOf(range.startContainer)?.closest(BUBBLE_SELECTOR);
  if (!bubble || !dom.messages.contains(bubble) || bubble.hidden) return null;
  let text = range.toString();
  if (!bubble.contains(range.endContainer)) {
    const clamped = range.cloneRange();
    clamped.setEnd(bubble, bubble.childNodes.length);
    if (clamped.toString().trim() !== text.trim()) return null;
    text = clamped.toString();
  }
  // The × on a queued message is a button, not part of what was said.
  const cancel = bubble.querySelector('.queued-cancel');
  if (cancel && range.intersectsNode(cancel)) text = text.replace(/\s*$/, '');
  if (!text.trim()) return null;
  return { text, turn: bubble.closest('.turn'), range };
}

function buildSelectionBar() {
  const root = node('div', 'selection-bar');
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', 'Selected text');
  root.hidden = true;
  const button = (label, run) => {
    const b = node('button', 'selection-btn');
    b.type = 'button';
    b.textContent = label;
    // Keep the selection: a click on the bar must not move it or the focus.
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (b.getAttribute('aria-disabled') === 'true') return;
      run();
    });
    root.appendChild(b);
    return b;
  };
  selectionBar.quote = button('Quote', quoteSelection);
  selectionBar.quote.title = 'Quote this in your message';
  selectionBar.side = button('Branch and quote', startSideChat);
  root.addEventListener('keydown', (e) => {
    const buttons = [selectionBar.quote, selectionBar.side];
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length].focus();
    }
  });
  document.body.appendChild(root);
  selectionBar.root = root;
}

function hideSelectionBar() {
  if (!selectionBar.root || selectionBar.root.hidden) return;
  const hadFocus = selectionBar.root.contains(document.activeElement);
  selectionBar.root.hidden = true;
  selectionBar.text = '';
  selectionBar.turn = null;
  if (hadFocus) dom.messages.focus?.({ preventScroll: true });
}

function showSelectionBar() {
  const found = messageSelection();
  if (!found) return hideSelectionBar();
  if (!selectionBar.root) buildSelectionBar();
  selectionBar.text = found.text;
  selectionBar.turn = found.turn;

  const reason = forkBlockedReason(found.turn);
  const side = selectionBar.side;
  side.setAttribute('aria-disabled', reason ? 'true' : 'false');
  side.classList.toggle('is-disabled', !!reason);
  side.title = reason || 'Branch a new chat up to this message, with this quoted in its box. This chat stays as it is.';

  const bar = selectionBar.root;
  bar.hidden = false;
  const rect = found.range.getBoundingClientRect();
  const first = found.range.getClientRects()[0] || rect;
  const box = dom.messages.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = bar;
  let top = rect.top - h - 8;
  if (top < box.top + 4) top = Math.min(rect.bottom + 8, window.innerHeight - h - 4);
  const centre = (first.left + first.right) / 2;
  const left = Math.max(8, Math.min(centre - w / 2, window.innerWidth - w - 8));
  bar.style.top = `${Math.round(top)}px`;
  bar.style.left = `${Math.round(left)}px`;
}

/** Put the quote into the composer at its caret, then hand it the focus. */
function insertQuoteIntoComposer(text) {
  const quote = QuoteText.quoteMarkdown(text);
  if (!quote) return;
  const input = dom.input;
  const r = QuoteText.insertQuote(input.value, input.selectionStart, input.selectionEnd, quote);
  input.value = r.value;
  resizeInput();
  saveDraft(input.value);
  input.focus();
  input.setSelectionRange(r.caret, r.caret);
}

function quoteSelection() {
  const text = selectionBar.text;
  hideSelectionBar();
  window.getSelection()?.removeAllRanges();
  insertQuoteIntoComposer(text);
}

async function startSideChat() {
  const { text, turn } = selectionBar;
  const reason = forkBlockedReason(turn);
  if (reason) return;
  hideSelectionBar();
  window.getSelection()?.removeAllRanges();
  const opened = await forkFrom(turn.msgMeta, { title: QuoteText.sideChatTitle(text) });
  if (opened) insertQuoteIntoComposer(text);
}

/** Shown once a selection settles, by mouse or keyboard; hidden as soon as it goes. */
function wireSelectionBar() {
  const settle = () => setTimeout(showSelectionBar, 0);
  dom.messages.addEventListener('mouseup', (e) => {
    if (e.button === 0) settle();
  });
  dom.messages.addEventListener('keyup', (e) => {
    if (e.shiftKey || e.key === 'Shift') settle();
  });
  document.addEventListener('selectionchange', () => {
    if (selectionBar.root && !selectionBar.root.hidden && !messageSelection()) hideSelectionBar();
  });
  // Right-click and the copy shortcut are left alone: only a primary press
  // somewhere else takes the bar down.
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || selectionBar.root?.contains(e.target)) return;
    hideSelectionBar();
  });
  dom.messages.addEventListener('scroll', hideSelectionBar, { passive: true });
  window.addEventListener('resize', hideSelectionBar);
  window.addEventListener('blur', hideSelectionBar);
  document.addEventListener('keydown', (e) => {
    const bar = selectionBar.root;
    if (!bar || bar.hidden) return;
    if (e.key === 'Escape') {
      hideSelectionBar();
      return;
    }
    // Tab from the transcript steps into the bar, so it can be reached without a mouse.
    const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
    if (e.key === 'Tab' && !e.shiftKey && !typing && !bar.contains(e.target)) {
      e.preventDefault();
      selectionBar.quote.focus();
    }
  });
}

if (typeof document !== 'undefined') wireSelectionBar();
