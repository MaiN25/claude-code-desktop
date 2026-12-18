'use strict';
/**
 * Stripped-down sub-agents for narrow, read-heavy jobs with a small result.
 *
 * These rules are what make one cheaper than doing the
 * job in the main chat, so they are not options:
 *  - no MCP servers (`strictMcpConfig`, empty `mcpServers`)
 *  - no CLAUDE.md, plugins or skills (`settingSources: []`)
 *  - only the tools the job needs, often none
 *  - an explicit cheap model at low effort, a short system prompt in place of
 *    Claude Code's large default, and a small turn cap
 *  - no saved session, so nothing appears in the sidebar
 *  - a short text result back to the caller
 * Never use one to edit files the main chat may be touching.
 */

const { resolveProfile, modelFor } = require('./profiles');
const { claudeBinary } = require('./cli-binary');
const procs = require('./procs');
const { loadSdk, serial } = require('./sdk');

/** One sub-agent at a time: background titling must never fan out into a dozen processes. */
const oneAtATime = serial();

/**
 * Run one sub-agent and return `{ text, costUsd }`.
 * @param {object} job
 * @param {string} job.prompt
 * @param {string} job.system      short system prompt; replaces the default
 * @param {'haiku'|'sonnet'} [job.model]
 * @param {string[]} [job.tools]   built-in tools allowed, e.g. ['Read', 'Grep', 'Glob']
 * @param {string} [job.cwd]
 * @param {string} [job.profileId]
 * @param {number} [job.maxTurns]
 * @param {number} [job.timeoutMs]
 */
function runSubagent(job) {
  // A check the user is waiting on cannot queue behind a two-minute review.
  if (job.queue === false) return runNow(job);
  return oneAtATime(() => runNow(job));
}

/**
 * Read a run's messages to its result. The latest thing it said is kept, so a
 * run that hits its turn cap or the timeout still returns what it found
 * instead of failing after being paid for.
 */
async function collectResult(q) {
  let text = '';
  let costUsd = 0;
  let last = '';
  let partial = false;
  try {
    for await (const message of q) {
      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        const said = (message.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (said) last = said;
        continue;
      }
      if (message.type !== 'result') continue;
      costUsd = message.total_cost_usd || 0;
      if (message.subtype === 'success') text = message.result || '';
      else if (last) {
        text = last;
        partial = true;
      } else throw new Error(message.result || message.subtype.replace(/_/g, ' '));
    }
  } catch (err) {
    // The SDK throws on a run that hits its turn cap, and on the timeout's
    // abort; either way, what it had said so far is still worth showing.
    if (!last) throw err;
    text = last;
    partial = true;
  }
  return { text, costUsd, partial };
}

async function runNow({ prompt, system, model = 'haiku', tools = [], cwd, profileId = 'ai', maxTurns = 2, timeoutMs = 120_000, effort = 'low' }) {
  // Helpers load no setup (settingSources: []), so nothing is copied for them.
  const { env } = resolveProfile(profileId, { sync: false });
  const { query } = await loadSdk();
  const executable = claudeBinary();
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  let pid = null;

  try {
    const q = query({
      prompt,
      options: {
        cwd: cwd || require('node:os').homedir(),
        env,
        ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
        // The provider's own name for the tier, e.g. a gateway's prefixed id.
        model: modelFor(profileId, model),
        effort,
        systemPrompt: system,
        tools,
        allowedTools: tools,
        strictMcpConfig: true,
        mcpServers: {},
        settingSources: [],
        persistSession: false,
        maxTurns,
        abortController,
        spawnClaudeCodeProcess: (opts) => procs.spawnTracked(opts, { onSpawn: (p) => (pid = p) }),
        // `tools` is the whole tool set and `allowedTools` approves exactly
        // those, so no permission callback is needed (the SDK warns if one
        // is set alongside: it would never be asked).
      },
    });
    const { text, costUsd, partial } = await collectResult(q);
    return { text: text.trim(), costUsd, partial };
  } finally {
    clearTimeout(timer);
    if (pid) procs.killTree(pid, 1500);
  }
}

/* ------------------------------- the jobs ------------------------------- */

/** S1: a short title and a one-line summary from a chat's opening messages. */
async function titleChat({ profileId, excerpt }) {
  const { text, costUsd } = await runSubagent({
    profileId,
    model: 'haiku',
    tools: [],
    maxTurns: 1,
    system:
      'You name chat sessions. Reply with exactly two lines and nothing else.\n'
      + 'Line 1: a title of at most 6 words, no quotes, no trailing period.\n'
      + 'Line 2: a summary of at most 18 words saying what the chat is for.',
    prompt: `Opening messages of the chat:\n\n${excerpt}`,
  });
  const [title = '', summary = ''] = text.split('\n').map((l) => l.replace(/^(line \d:|title:|summary:)\s*/i, '').trim()).filter(Boolean);
  return { title: title.slice(0, 80), summary: summary.slice(0, 200), costUsd };
}

/**
 * S2: a short read-only review of one change. The app attaches the file's
 * current text around the change, so the reviewer spends its few tool calls
 * on callers rather than re-reading the file it was handed: every tool
 * result is re-sent on each later turn.
 */
function reviewDiff({ profileId, cwd, filePath, diff, excerpt = '', whole = false }) {
  const given = whole
    ? 'The diff is the whole new file, so do not Read it.'
    : excerpt
      ? 'The current text around the change is attached with line numbers; Read the file only for lines outside it.'
      : '';
  return runSubagent({
    profileId,
    cwd,
    model: 'sonnet',
    tools: ['Read', 'Grep', 'Glob'],
    maxTurns: 4,
    system:
      'You review one code change; you cannot edit. Check its callers before you judge. '
      + 'Use at most 3 tool calls: Grep with output_mode files_with_matches or a head_limit, Read with offset and limit. '
      + 'Then reply with at most 5 bullets, most important first: bugs, broken callers, missed cases, risky behaviour. '
      + 'If it looks right, say so in one line. No preamble, no praise, no restating the diff.',
    prompt: [`File: ${filePath}`, given, `Unified diff:\n${diff}`, excerpt && `Current file around the change:\n${excerpt}`]
      .filter(Boolean)
      .join('\n\n'),
  });
}

/**
 * One pass of `/review` (see review-pipeline.js): read-only, own system
 * prompt, no queue, so the three passes run together. At most 3 passes are
 * ever started by one `/review`, so this cannot fan out.
 */
function reviewPass({ profileId, cwd, pass, prompt }) {
  return runSubagent({
    profileId,
    cwd,
    model: pass.model,
    tools: ['Read', 'Grep', 'Glob'],
    maxTurns: pass.maxTurns || 5,
    effort: pass.effort,
    timeoutMs: 180_000,
    queue: false,
    system: pass.system,
    prompt,
  });
}

/** S3: rank keyword hits for a plain-language question. */
async function rankSearch({ profileId, question, candidates }) {
  const list = candidates
    .map((c, i) => `[${i}] ${c.title}\n${c.snippets.join('\n')}`)
    .join('\n\n')
    .slice(0, 24_000);
  const { text, costUsd } = await runSubagent({
    profileId,
    model: 'haiku',
    tools: [],
    maxTurns: 1,
    system:
      'You pick which past chats answer a question, from numbered excerpts. '
      + 'Reply with up to 5 lines, best first, each "<number>: <why, at most 12 words>". '
      + 'Reply "none" if no excerpt fits.',
    prompt: `Question: ${question}\n\nExcerpts:\n${list}`,
  });
  const picks = [];
  for (const line of text.split('\n')) {
    const m = /^\s*\[?(\d+)\]?\s*[:.)-]\s*(.*)$/.exec(line);
    if (m && candidates[Number(m[1])]) picks.push({ index: Number(m[1]), why: m[2].trim() });
  }
  return { picks, costUsd };
}

/**
 * Is the next message a new task, or more of the same chat? Answered by
 * Sonnet from the chat's title, its last messages and the new one: Haiku
 * judged borderline cases ("use this setup to build a new agent") either way
 * from one run to the next. About $0.004 a check, run only in long chats. A new task in a
 * long chat re-sends all of that chat's history on every turn for nothing.
 */
async function topicCheck({ profileId, title, recent, next }) {
  const { text, costUsd } = await runSubagent({
    profileId,
    model: 'sonnet',
    tools: [],
    maxTurns: 1,
    queue: false,
    timeoutMs: 15_000,
    system:
      'A chat has been producing one deliverable. Decide whether a new message asks for more of that same deliverable, '
      + 'or for a different one.\n'
      + 'Same: fixing, testing, explaining, adjusting, committing or pushing what this chat made; answering a question about it; "continue".\n'
      + 'New: any other deliverable, even one that uses or builds on what this chat made, because a fresh chat can do it from a one-line brief. '
      + 'A message that names a new thing to create ("a new agent", "a dashboard", "a doc", "release notes") is new. '
      + 'Openers like "now that we got that", "next", "moving on" usually mean new.\n'
      + 'Examples: "also fix the typo in that file" → same. "push it" → same. "why did that test fail?" → same. '
      + '"now that the API works, build a dashboard for it" → new. "next, write the release notes" → new. '
      + '"use this setup to create a new agent" → new.\n'
      + 'Reply in two lines. Line 1: the deliverable this chat was producing, then the one the new message asks for. '
      + 'Line 2: exactly one word, same or new.',
    prompt: `Chat title: ${title}\n\nRecent messages:\n${recent}\n\nNew message:\n${next}`,
  });
  // The verdict is the last line; the line before it is the reason, which steadies the answer.
  const last = text.trim().split('\n').pop().trim().toLowerCase();
  return { verdict: /^\W*new\W*$/.test(last) ? 'new' : 'same', costUsd };
}

module.exports = { titleChat, reviewDiff, reviewPass, rankSearch, topicCheck };
