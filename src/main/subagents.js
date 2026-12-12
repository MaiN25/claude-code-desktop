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

let sdkPromise = null;
const sdk = () => (sdkPromise ||= import('@anthropic-ai/claude-agent-sdk'));

/** One sub-agent at a time: background titling must never fan out into a dozen processes. */
let chain = Promise.resolve();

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
  const run = chain.then(() => runNow(job));
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function runNow({ prompt, system, model = 'haiku', tools = [], cwd, profileId = 'ai', maxTurns = 2, timeoutMs = 120_000 }) {
  const { env } = resolveProfile(profileId);
  const { query } = await sdk();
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
        effort: 'low',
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
    let text = '';
    let costUsd = 0;
    // The latest thing it said, so a run that hits its turn cap or the
    // timeout still returns what it found instead of failing after being paid for.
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
      if (!(abortController.signal.aborted && last)) throw err;
      text = last;
      partial = true;
    }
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

module.exports = { runSubagent, titleChat, reviewDiff, rankSearch };
