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
    for await (const message of q) {
      if (message.type !== 'result') continue;
      costUsd = message.total_cost_usd || 0;
      if (message.subtype === 'success') text = message.result || '';
      else if (!text) throw new Error(message.result || message.subtype.replace(/_/g, ' '));
    }
    return { text: text.trim(), costUsd };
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

/** S2: a short read-only review of one change. */
function reviewDiff({ profileId, cwd, filePath, diff }) {
  return runSubagent({
    profileId,
    cwd,
    model: 'sonnet',
    tools: ['Read', 'Grep', 'Glob'],
    maxTurns: 6,
    system:
      'You review one code change. Open the file and check its callers before you judge; you cannot edit. '
      + 'Reply with at most 5 bullets, most important first: bugs, broken callers, missed cases, risky behaviour. '
      + 'If it looks right, say so in one line. No preamble, no praise, no restating the diff.',
    prompt: `File: ${filePath}\n\nUnified diff:\n${diff}`,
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
