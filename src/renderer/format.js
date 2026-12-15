'use strict';
/*
 * How numbers, sizes, times and counts read in the window: tokens as "1.2M",
 * money to the cent or tenth of a cent, "3h ago", "2 chats". Kept in one
 * place so every panel says them the same way.
 *
 * No DOM, so it is testable under node, the same way markdown.js works.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Format = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DAY_MS = 86400000;

  /** "950", "12.5K", "1.2M"; a dash for anything that is not a number. */
  function formatTokens(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return String(n);
  }

  /** "just now", "5m ago", "3h ago", "2d ago", then the date. */
  function relativeTime(ms, now = Date.now()) {
    const mins = Math.round((now - ms) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.round(hours / 24);
    return days < 7 ? `${days}d ago` : new Date(ms).toLocaleDateString();
  }

  /** The chat list's date heading: Today, Yesterday, Previous 7 days, then the month. */
  function dayGroup(ms, now = Date.now()) {
    const at = new Date(now);
    const midnight = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
    if (ms >= midnight) return 'Today';
    if (ms >= midnight - DAY_MS) return 'Yesterday';
    if (ms >= midnight - 6 * DAY_MS) return 'Previous 7 days';
    return new Date(ms).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }

  /** Dollars: whole above $100, cents above $1, tenths of a cent below. */
  const money = (usd) => (usd >= 100 ? `$${usd.toFixed(0)}` : usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`);

  /** 'YYYY-MM-DD' in local time: the key a day's spend is stored under. */
  const dayKey = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  /** A file size: GB and MB to one decimal, else whole KB (never 0 KB). */
  const bytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

  /** "42s" or "3m 05s"; empty under a second or without a number. */
  function formatDuration(ms) {
    if (typeof ms !== 'number' || ms < 1000) return '';
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }

  /** "1 chat", "3 chats": a count with its word, made plural by an s. */
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  return { formatTokens, relativeTime, dayGroup, money, dayKey, bytes, formatDuration, plural };
});
