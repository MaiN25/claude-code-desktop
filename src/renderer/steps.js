'use strict';
/*
 * How a run of tool calls is named and summarised.
 *
 * No DOM, so it is testable under node: the renderer loads it as a script and
 * the tests require it directly, the same way markdown.js and groups.js work.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Steps = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * A tool call said as a verb. `mcp__slack-mcp__reply_in_thread` is a wire
   * name, not something to read in a transcript, so the server drops away and
   * the rest becomes words.
   */
  function toolVerb(name) {
    switch (name) {
      case 'Read': return 'Read';
      case 'NotebookRead': return 'Read';
      case 'Write': return 'Wrote';
      case 'Edit': case 'NotebookEdit': return 'Edited';
      case 'Bash': return 'Ran';
      case 'BashOutput': return 'Read output of';
      case 'Glob': case 'Grep': return 'Searched';
      case 'WebFetch': return 'Fetched';
      case 'WebSearch': return 'Searched the web';
      case 'Agent': case 'Task': return 'Delegated';
      case 'Skill': return 'Used skill';
      default: break;
    }
    const mcp = /^mcp__([^_]+(?:[^_]|_(?!_))*)__(.+)$/.exec(name);
    const bare = mcp ? mcp[2] : name;
    const words = bare.replace(/[_-]+/g, ' ').trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
  }

  /** Which bucket a step counts towards in a group's one-line summary. */
  function stepCategory(name) {
    if (/^(Read|NotebookRead|BashOutput)$/.test(name)) return 'read';
    if (/^(Glob|Grep)$/.test(name)) return 'search';
    if (name === 'Bash') return 'bash';
    if (/^(Write|Edit|NotebookEdit)$/.test(name)) return 'edit';
    if (/^(WebFetch|WebSearch)$/.test(name)) return 'web';
    if (name === 'Thinking') return 'think';
    return 'tool';
  }

  const basename = (p) => String(p || '').split('/').filter(Boolean).pop() || '';

  /**
   * One line for a run of steps: "Read phase-03.md, ran 2 commands, called 3
   * tools". A single step of a kind is named; several are counted. Thinking is
   * not an action, so it is only mentioned when it is all there was.
   */
  function summarizeSteps(items) {
    const byKind = new Map();
    for (const item of items) {
      const kind = stepCategory(item.name);
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind).push(item);
    }
    const phrases = [];
    const say = (kind, one, many) => {
      const list = byKind.get(kind);
      if (!list) return;
      phrases.push(list.length === 1 ? one(list[0]) : many(list.length));
    };
    const target = (item, ...keys) => {
      for (const key of keys) {
        const value = item.input?.[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
      return '';
    };
    say('read',
      (i) => `read ${basename(target(i, 'file_path', 'notebook_path')) || 'a file'}`,
      (n) => `read ${n} files`);
    say('search',
      (i) => `searched for ${target(i, 'pattern') || 'a pattern'}`,
      (n) => `ran ${n} searches`);
    say('bash', () => 'ran a command', (n) => `ran ${n} commands`);
    say('edit',
      (i) => `edited ${basename(target(i, 'file_path', 'notebook_path')) || 'a file'}`,
      (n) => `edited ${n} files`);
    say('web', (i) => `looked up ${target(i, 'query', 'url') || 'the web'}`, (n) => `${n} web lookups`);
    say('tool', (i) => `called ${toolVerb(i.name).toLowerCase()}`, (n) => `called ${n} tools`);
    if (!phrases.length && byKind.has('think')) phrases.push('thought it through');
    if (!phrases.length) return 'Worked on it';

    const line = phrases.join(', ');
    return line.charAt(0).toUpperCase() + line.slice(1);
  }

  return { toolVerb, stepCategory, summarizeSteps };
});
