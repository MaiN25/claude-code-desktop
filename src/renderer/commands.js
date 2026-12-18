'use strict';
/*
 * Slash commands in the composer: which ones match what was typed, and which
 * the app runs itself.
 *
 * Some commands open a terminal screen (/mcp, /model, /login…) that cannot
 * work through the SDK, so the app answers them with its own UI instead of
 * sending them. They are listed here, with the description the / list shows.
 *
 * No DOM, so it is testable under node: the renderer loads it as a script and
 * the tests require it directly, the same way paths.js works.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Commands = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** Commands the app handles before anything is sent. `action` names what chat.js does. */
  const APP_COMMANDS = [
    { name: 'clear', aliases: ['reset', 'new'], description: 'Start a new chat', action: 'new-chat' },
    { name: 'compact', description: 'Compact the chat, keeping goals, decisions and open tasks', action: 'compact' },
    { name: 'config', aliases: ['settings'], description: 'Change Claude Code settings', action: 'claude-settings' },
    { name: 'context', description: 'Show what fills the context, in the info panel', action: 'context' },
    { name: 'cost', description: 'Show spend, in the info panel', action: 'spend' },
    { name: 'login', description: 'Sign in, or add or switch a provider', action: 'providers' },
    { name: 'mcp', description: 'Turn connectors on or off for this chat', action: 'connectors' },
    { name: 'model', description: 'Pick the model for this chat', action: 'model' },
    // Not `review`: that name is Claude Code's own and this must not hide it.
    { name: 'multireview', description: 'Review the working diff in three read-only passes (costs a few cents; asks first)', action: 'multi-review', argumentHint: '[fresh]' },
    { name: 'permissions', aliases: ['allowed-tools'], description: 'See and change permission rules', action: 'permissions' },
    { name: 'stats', description: 'Show spend, in the info panel', action: 'spend' },
    { name: 'usage', description: 'Show plan usage and spend, in the info panel', action: 'usage' },
  ].map((c) => ({ argumentHint: '', aliases: [], ...c, builtin: true, app: true }));

  const lower = (s) => String(s || '').toLowerCase();

  /** A command as the list shows it, from a full entry or a bare name. */
  function normalize(c) {
    if (typeof c === 'string') return { name: c.replace(/^\//, ''), description: '', argumentHint: '', aliases: [], builtin: false };
    return {
      ...c,
      name: String(c.name || '').replace(/^\//, ''),
      description: c.description || '',
      argumentHint: c.argumentHint || '',
      aliases: Array.isArray(c.aliases) ? c.aliases : [],
    };
  }

  /**
   * The list the / popup offers: what Claude Code reports (full entries or
   * names only), with the app's own commands in place of those of the same
   * name or alias, and added when Claude Code does not list them.
   */
  function mergeCommands(list, app = APP_COMMANDS) {
    const taken = new Set();
    for (const a of app) for (const n of [a.name, ...a.aliases]) taken.add(lower(n));
    const seen = new Set();
    const out = [];
    for (const raw of list || []) {
      if (!raw) continue;
      const c = normalize(raw);
      if (!c.name || taken.has(lower(c.name)) || seen.has(lower(c.name))) continue;
      seen.add(lower(c.name));
      out.push(c);
    }
    return [...out, ...app];
  }

  /** A description cut to its first line and sentence, at most `max` characters. */
  function oneLine(text, max = 90) {
    const first = String(text || '').replace(/\s+/g, ' ').trim();
    const sentence = /^.*?[.!?](?=\s|$)/.exec(first)?.[0] || first;
    return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
  }

  /** Names the popup never offers: internal `__*` workflows and entries Claude Code marks removed. */
  const hidden = (c) => /^__/.test(c.name) || /^\(removed\)/i.test(c.description || '');

  /**
   * Matched commands as the popup lists them: internal and removed entries
   * dropped, descriptions cut to one line, and grouped App, Built-in, Skills
   * (the match order kept inside each group).
   */
  function groupCommands(list) {
    const rows = (list || []).filter((c) => !hidden(c)).map((c) => ({ ...c, description: oneLine(c.description) }));
    const of = (c) => (c.app ? 'App' : c.builtin ? 'Built-in' : 'Skills');
    return ['App', 'Built-in', 'Skills'].map((group) => ({ group, items: rows.filter((c) => of(c) === group) })).filter((g) => g.items.length);
  }

  /**
   * What is typed after `/`, while the caret is still in the first word of a
   * message that starts with `/`. Null when the popup should not show.
   */
  function slashQuery(text, caret) {
    const s = String(text || '');
    if (!s.startsWith('/')) return null;
    const pos = caret == null ? s.length : caret;
    if (pos < 1) return null;
    const end = s.search(/\s/);
    const wordEnd = end === -1 ? s.length : end;
    if (pos > wordEnd) return null;
    return s.slice(1, wordEnd);
  }

  /**
   * Commands matching a query: by name prefix, then alias prefix, then name
   * or alias substring. Shorter names first within a rank, then A to Z.
   */
  function matchCommands(list, query) {
    const q = lower(query);
    const ranked = [];
    for (const c of list || []) {
      const name = lower(c.name);
      const aliases = (c.aliases || []).map(lower);
      let rank;
      if (!q) rank = 0;
      else if (name === q) rank = 0;
      else if (name.startsWith(q)) rank = 1;
      else if (aliases.some((a) => a.startsWith(q))) rank = 2;
      else if (name.includes(q)) rank = 3;
      else if (aliases.some((a) => a.includes(q))) rank = 4;
      else continue;
      ranked.push({ c, rank });
    }
    ranked.sort((a, b) => a.rank - b.rank || (q ? a.c.name.length - b.c.name.length : 0) || a.c.name.localeCompare(b.c.name));
    return ranked.map((r) => r.c);
  }

  /**
   * The message with its first word replaced by `/name `, and where the caret
   * goes: just after that space. Whatever followed the first word is kept.
   */
  function complete(text, name) {
    const s = String(text || '');
    const end = s.search(/\s/);
    const rest = end === -1 ? '' : s.slice(end).replace(/^[ \t]+/, '');
    const head = `/${name} `;
    return { text: head + rest, caret: head.length };
  }

  /** `{ name, args }` when the whole message is one slash command, else null. */
  function parseSlash(text) {
    const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
    return m ? { name: m[1], args: (m[2] || '').trim() } : null;
  }

  /** The app command a message is, with its args, or null when it goes to Claude Code. */
  function appCommandFor(text, app = APP_COMMANDS) {
    const parsed = parseSlash(text);
    if (!parsed) return null;
    const n = lower(parsed.name);
    const command = app.find((c) => lower(c.name) === n || c.aliases.some((a) => lower(a) === n));
    return command ? { ...command, args: parsed.args } : null;
  }

  return { APP_COMMANDS, groupCommands, mergeCommands, slashQuery, matchCommands, complete, parseSlash, appCommandFor };
});
