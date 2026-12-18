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
  /** The connector tool that proposes a sub-chat. */
  const SUB_CHAT_TOOL = 'mcp__sub-chats__propose_sub_chat';

  /** Whether a tool starts a subagent (the SDK called it Task before Agent). */
  const isSubagentTool = (name) => name === 'Agent' || name === 'Task';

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
      case SUB_CHAT_TOOL: return 'Suggested a sub-chat';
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
    if (name === 'Thinking' || name === 'Meta') return 'think';
    return 'tool';
  }

  const basename = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';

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
    say('tool', (i) => {
      if (i.name === 'Skill') return `used the ${target(i, 'skill', 'name', 'command') || 'a'} skill`;
      if (i.name === SUB_CHAT_TOOL) return 'suggested a sub-chat';
      return `called ${toolVerb(i.name).toLowerCase()}`;
    }, (n) => `called ${n} tools`);
    if (!phrases.length && byKind.has('think')) phrases.push('thought it through');
    if (!phrases.length) return 'Worked on it';

    const line = phrases.join(', ');
    return line.charAt(0).toUpperCase() + line.slice(1);
  }

  /**
   * What a turn did, as a few readable lines, merging neighbouring steps of
   * the same kind: "Read auth.ts, config.ts", "Ran: Install deps; Run tests".
   * Commands use the description Claude gives them, not the raw command.
   */
  function outlineSteps(items) {
    const max = 8;
    const lines = [];
    let run = null;
    const label = (item) => {
      const kind = stepCategory(item.name);
      const input = item.input || {};
      if (kind === 'read' || kind === 'edit') return basename(input.file_path || input.notebook_path) || 'a file';
      if (kind === 'search') return input.pattern || input.query || 'a pattern';
      if (kind === 'bash') return input.description || String(input.command || 'a command').split('\n')[0].slice(0, 60);
      if (kind === 'web') return input.query || input.url || 'the web';
      if (isSubagentTool(item.name)) return input.description || 'a task';
      if (item.name === 'Skill') return `the ${input.skill || input.name || input.command || ''} skill`.replace('the  skill', 'a skill');
      return toolVerb(item.name).toLowerCase();
    };
    const head = {
      read: 'Read', edit: 'Edited', search: 'Searched for', bash: 'Ran', web: 'Looked up', tool: 'Used',
    };
    const flush = () => {
      if (!run) return;
      const unique = [...new Set(run.labels)];
      const shown = unique.slice(0, 3).join(run.kind === 'bash' ? '; ' : ', ');
      const more = unique.length > 3 ? ` (+${unique.length - 3} more)` : '';
      const verb = run.agent ? 'Delegated' : head[run.kind] || 'Used';
      lines.push(`${verb}${run.kind === 'bash' || run.agent ? ':' : ''} ${shown}${more}`);
      run = null;
    };
    for (const item of items) {
      const kind = stepCategory(item.name);
      if (kind === 'think') continue;
      const agent = isSubagentTool(item.name);
      const key = agent ? 'agent' : kind;
      if (!run || run.key !== key) {
        flush();
        run = { key, kind, agent, labels: [] };
      }
      run.labels.push(label(item));
    }
    flush();
    if (lines.length <= max) return lines;
    return [...lines.slice(0, max - 1), `…and ${lines.length - max + 1} more steps`];
  }

  /**
   * The plan from Claude's to-do tools, as [{ text, status }]: TodoWrite
   * sends the whole list each time; TaskCreate adds one and TaskUpdate
   * changes one, so those update `plan` in place.
   */
  function applyPlanTool(plan, name, input) {
    const list = Array.isArray(plan) ? plan.slice() : [];
    if (name === 'TodoWrite' && Array.isArray(input?.todos)) {
      return input.todos.map((t) => ({ id: t.id || t.content, text: t.content || t.activeForm || '', status: t.status || 'pending' }));
    }
    if (name === 'TaskCreate' && input) {
      list.push({ id: input.taskId || input.id || input.subject || input.description, text: input.subject || input.description || '', status: input.status || 'pending' });
      return list;
    }
    if (name === 'TaskUpdate' && input) {
      const key = input.taskId || input.id;
      const at = list.findIndex((t) => t.id === key);
      if (at >= 0) list[at] = { ...list[at], ...(input.status ? { status: input.status } : {}), ...(input.subject ? { text: input.subject } : {}) };
      return list;
    }
    return null;
  }

  /**
   * A group's subagents in a few words, from their statuses (running, done,
   * failed, stopped): "2 of 4 agents running" while any run, else what they
   * came to, "4 agents done" or "3 agents done, 1 failed". Empty for none.
   */
  function agentTally(statuses) {
    const list = Array.isArray(statuses) ? statuses : [];
    if (!list.length) return '';
    const agents = (n) => `${n} agent${n === 1 ? '' : 's'}`;
    const count = (s) => list.filter((x) => x === s).length;
    const running = count('running');
    if (running) return list.length === 1 ? '1 agent running' : `${running} of ${agents(list.length)} running`;
    const parts = [];
    for (const status of ['done', 'failed', 'stopped']) {
      const n = count(status);
      if (n) parts.push(parts.length ? `${n} ${status}` : `${agents(n)} ${status}`);
    }
    // An unknown status still counts, as finished.
    const other = list.length - list.filter((s) => ['done', 'failed', 'stopped'].includes(s)).length;
    if (other) parts.push(parts.length ? `${other} finished` : `${agents(other)} finished`);
    return parts.join(', ');
  }

  return { SUB_CHAT_TOOL, isSubagentTool, toolVerb, summarizeSteps, outlineSteps, applyPlanTool, agentTally };
});
