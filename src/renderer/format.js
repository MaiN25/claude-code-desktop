'use strict';
/*
 * How numbers, sizes, times and counts read in the window: tokens as "1.2M",
 * money to the cent, "3h ago", "2 chats". Kept in one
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

  /** Dollars everywhere the same way: two decimals and thousands separators, "$17,338.00". */
  const money = (usd) => {
    const n = typeof usd === 'number' && isFinite(usd) ? usd : 0;
    const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${n < 0 ? '-' : ''}$${body}`;
  };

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

  /** A countdown in seconds as "4:05": minutes, then two-digit seconds. */
  const countdown = (secs) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

  /** "1 chat", "3 chats": a count with its word, made plural by an s. */
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  /** A model's menu label: "Haiku 5.5 · claude-haiku-5-5", the provider's own id added when the label lacks it. */
  function modelLabel(m) {
    const real = m.resolved && m.resolved !== m.value && !m.label.includes(m.resolved) ? m.resolved : '';
    return real ? `${m.label} · ${real}` : m.label;
  }

  /** The same label for a model id (or alias) among the listed `models`; the id itself when it is not listed. */
  function modelName(id, models = []) {
    if (!id) return '';
    const m = models.find((x) => x.value === id || x.resolved === id);
    return m ? modelLabel(m) : id;
  }

  return { modelLabel, modelName, DAY_MS, formatTokens, relativeTime, dayGroup, money, dayKey, bytes, formatDuration, countdown, plural };
});
