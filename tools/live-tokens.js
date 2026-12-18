#!/usr/bin/env node
/**
 * Live check of the token-saving features, through the app's real runner:
 * compact window, connectors off before the first turn, subagent model and
 * brief, the Bash limit, MCP reply compression with its saved full copy, and
 * the sub-chat proposal tool.
 *
 *   npm run check:tokens
 *
 * Runs on Haiku at low effort (about 5 cents) in a temp folder, against a
 * local test connector (tools/test-mcp.js) that returns synthetic data. Its
 * history folder and temp folders are deleted at the end.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-live-data-'));
// Chats run on your own "ai" provider, so its settings come along; everything
// else the run writes (process registry, tool output) stays in the temp folder.
const realProviders = path.join(require('../src/main/platform').dataDir(), 'providers.json');
if (fs.existsSync(realProviders)) fs.copyFileSync(realProviders, path.join(data, 'providers.json'));
fs.chmodSync(data, 0o700);
process.env.CCD_DATA_DIR = data;
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-live-work-')));
const server = path.join(__dirname, 'test-mcp.js');
fs.writeFileSync(path.join(work, '.mcp.json'), JSON.stringify({
  mcpServers: { ccdtest: { command: process.execPath, args: [server] }, ccdtest2: { command: process.execPath, args: [server] } },
}));
fs.mkdirSync(path.join(work, '.claude'));
fs.writeFileSync(path.join(work, '.claude', 'settings.local.json'), JSON.stringify({ enableAllProjectMcpServers: true }));

const { Conversation } = require(path.join(__dirname, '..', 'src', 'main', 'runner'));
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail });

function open(opts) {
  const events = [];
  let resolveTurn;
  const c = new Conversation({
    profileId: 'ai', cwd: work, permissionMode: 'default', effort: 'low',
    compactAt: 200000, subagentModel: 'sonnet', ...opts,
    emit: (e) => {
      events.push(e);
      if (e.kind === 'permission-request') {
        c.respondToPermission(e.requestId, 'allow');
      }
      if (e.kind === 'sub-chat-proposal') c.respondToSubChat(e.requestId, 'start', e.title);
      if (e.kind === 'turn-end' && resolveTurn) resolveTurn(e);
    },
  });
  c.events = events;
  c.turn = (text) => new Promise((resolve) => {
    resolveTurn = resolve;
    c.send(text);
  });
  return c;
}

const envOf = (pid) => {
  try {
    return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  } catch {
    return '';
  }
};
const envVar = (envText, name) => (new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(envText) || [])[1] || null;

(async () => {
  let total = 0;
  try {
    // 1. Start-up: env, compact window, connector off before the first turn. No tokens.
    const c = open({ model: 'haiku', mcpOff: ['ccdtest2'] });
    const t0 = Date.now();
    await c.start();
    check('Chat opens without waiting on connector switches', Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
    await c.switching;
    const status = await c.mcpServerStatus();
    const s1 = status.find((s) => s.name === 'ccdtest')?.status;
    const s2 = status.find((s) => s.name === 'ccdtest2')?.status;
    check('Connector switched off before the first turn', s2 === 'disabled' && s1 && s1 !== 'disabled', `ccdtest=${s1}, ccdtest2=${s2}`);
    const usage = await c.getContextUsage('summary');
    check('Compacts at 200k, set from the app', usage?.autocompactSource === 'env' && usage?.autoCompactThreshold < 200000, `${usage?.autocompactSource}, threshold ${usage?.autoCompactThreshold}`);
    const env = envOf(c.pid);
    check('Env: MCP output cap and compact window reach Claude Code', envVar(env, 'MAX_MCP_OUTPUT_TOKENS') === '500000' && envVar(env, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW') === '200000', `MAX_MCP_OUTPUT_TOKENS=${envVar(env, 'MAX_MCP_OUTPUT_TOKENS')}, WINDOW=${envVar(env, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW')}`);
    check('Haiku chat on a fixed Sonnet setting: subagents run on Sonnet', envVar(env, 'CLAUDE_CODE_SUBAGENT_MODEL') === 'sonnet', `CLAUDE_CODE_SUBAGENT_MODEL=${envVar(env, 'CLAUDE_CODE_SUBAGENT_MODEL')}`);

    // 2. Big JSON reply: compressed, full copy saved, read back with no permission card.
    let t = await c.turn('Call the big_json tool of the ccdtest server exactly once. Its reply will be compressed and will name a saved file with the full reply. Use Grep on that saved file to find the summary of ticket PROJ-1777, then reply with only that summary text.');
    total += t.costUsd || 0;
    const initOff = c.events.find((e) => e.kind === 'init')?.mcpServers?.find((m) => m.name === 'ccdtest2')?.status;
    check('First turn already starts with the connector off', initOff === 'disabled', `ccdtest2 at first turn: ${initOff}`);
    const notice = c.events.find((e) => e.kind === 'notice' && /Compressed a large mcp__ccdtest__big_json/.test(e.text));
    check('Big JSON reply compressed, with a notice', notice, notice?.text);
    const result = c.events.find((e) => e.kind === 'tool-result' && /Compressed json reply/.test(e.text || ''));
    const savedAt = result && (/saved at (\S+?)(?:\.\s| with )/.exec(result.text) || [])[1];
    check('Claude sees the compressed reply, not the original', result && result.text.length < 40000, result ? `${result.text.length} chars seen (original ~${(370000).toLocaleString()})` : 'no compressed tool result seen');
    let parsed = null;
    try {
      parsed = JSON.parse(result.text.slice(0, result.text.lastIndexOf('\n\n[Compressed')));
    } catch { /* checked below */ }
    check('Compressed JSON still parses, keeps cursor and error row', parsed && parsed.nextCursor === 'cursor-xyz-987' && JSON.stringify(parsed).includes('Failed: deploy error'), parsed ? `rows kept ${parsed.issues?.rows?.length}` : 'did not parse');
    check('Full copy saved, private', savedAt && fs.existsSync(savedAt) && (fs.statSync(savedAt).mode & 0o777) === 0o600 && fs.readFileSync(savedAt, 'utf8').includes('zebra-4711'), savedAt || 'no path');
    const readBack = c.events.filter((e) => e.kind === 'tool-use' && /tool-output/.test(JSON.stringify(e.input || {})));
    const asked = c.events.filter((e) => e.kind === 'permission-request' && /tool-output/.test(JSON.stringify(e.input || {})));
    check('Claude read the saved copy with no permission card', readBack.length > 0 && asked.length === 0, `${readBack.map((e) => e.name).join(',') || 'no read'}; permission cards: ${asked.length}`);
    const answer = c.events.filter((e) => e.kind === 'assistant-text' && !e.lane).map((e) => e.text).join(' ');
    check('Answer came from the saved copy', /zebra-4711/.test(answer), answer.slice(0, 120));

    // 3. Medium JSON: tidy only. Big log: samples and the error.
    t = await c.turn('Call the medium_json tool and then the big_log tool of the ccdtest server, once each. Reply with one line: the number of items in medium_json, and the ERROR line in the log.');
    total += t.costUsd || 0;
    const tidy = c.events.find((e) => e.kind === 'tool-result' && /Reformatted to save context/.test(e.text || ''));
    check('Medium JSON reformatted with nothing dropped', tidy, tidy ? `${tidy.text.length} chars` : 'no tidy result');
    const log = c.events.find((e) => e.kind === 'tool-result' && /Compressed log reply/.test(e.text || ''));
    check('Big log compressed by pattern, error kept', log && /ERROR payment failed for order 4242/.test(log.text) && /similar\)/.test(log.text), log ? `${log.text.length} chars` : 'no log result');

    // 4. Bash output limit.
    t = await c.turn('Run this exact command with Bash: seq 1 30000 . Then reply only "done".');
    total += t.costUsd || 0;
    const bash = c.events.filter((e) => e.kind === 'tool-result' && /\b29999\b|\b1\n2\n3\n/.test(e.text || '')).pop()
      || c.events.filter((e) => e.kind === 'tool-result').pop();
    check('Bash output held near 12k characters', bash && bash.text.length < 14000, bash ? `${bash.text.length} chars seen (full output ~169k)` : 'no bash result');

    // 5. Subagent brief: a tiny subagent run, then look for the brief in its transcript.
    t = await c.turn('Use the Agent tool once with subagent_type general-purpose and the prompt "Reply with the word ok." Then reply only "done".');
    total += t.costUsd || 0;
    const proj = path.join(os.homedir(), '.claude', 'projects', work.replace(/[^A-Za-z0-9]/g, '-'));
    let briefFound = false;
    try {
      const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? walk(path.join(d, x.name)) : [path.join(d, x.name)]));
      briefFound = walk(proj).filter((f) => f.includes('subagent')).some((f) => fs.readFileSync(f, 'utf8').includes('Your final report is added to the parent chat'));
    } catch { /* reported below */ }
    check('Subagents receive the short-report brief', briefFound, briefFound ? 'found in the subagent transcript' : `not found under ${proj}`);
    c.dispose();

    // 6. An Opus chat gets Sonnet subagents. No message sent.
    const o = open({ model: 'opus' });
    await o.start();
    await o.getContextUsage('summary');
    const oenv = envOf(o.pid);
    check('Opus chat on a fixed Sonnet setting: subagents run on Sonnet', envVar(oenv, 'CLAUDE_CODE_SUBAGENT_MODEL') === 'sonnet', `CLAUDE_CODE_SUBAGENT_MODEL=${envVar(oenv, 'CLAUDE_CODE_SUBAGENT_MODEL')}`);
    o.dispose();

    // 7. Sub-chat: Claude proposes, the card's Start comes back, Claude leaves the work alone.
    const sc = open({ model: 'haiku' });
    await sc.start();
    t = await sc.turn('Use the propose_sub_chat tool exactly once, with the title "Sea haiku" and a brief asking for a file '
      + 'haiku.txt holding a haiku about the sea. Then follow what the tool tells you.');
    total += t.costUsd || 0;
    const proposal = sc.events.find((e) => e.kind === 'sub-chat-proposal');
    check('Sub-chat: Claude proposes with a title and brief', proposal && proposal.title && /haiku/i.test(proposal.brief), proposal ? `"${proposal.title}": ${proposal.brief.slice(0, 80)}` : 'no proposal');
    const scAsked = sc.events.filter((e) => e.kind === 'permission-request' && /propose_sub_chat/.test(e.toolName));
    check('Sub-chat: no permission card for the proposal', proposal && scAsked.length === 0, `permission cards: ${scAsked.length}`);
    const scResult = sc.events.find((e) => e.kind === 'tool-result' && /as its own chat/.test(e.text || ''));
    check('Sub-chat: Claude is told the work moved, and does not do it here', scResult && !fs.existsSync(path.join(work, 'haiku.txt')), scResult ? 'told; haiku.txt not written here' : 'no tool result');
    const scInit = sc.events.find((e) => e.kind === 'init');
    const names = (scInit?.mcpServers || []).map((m) => m.name);
    check('Sub-chat: the app\'s own server is hidden from the connector list, others still load', !names.includes('sub-chats') && names.includes('ccdtest'), names.join(', '));
    sc.dispose();
  } catch (err) {
    check('Run finished without an exception', false, err.stack || String(err));
  } finally {
    for (const r of results) console.log(`${r.ok ? '✔' : '✘'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    console.log(`Cost ~$${total.toFixed(4)}`);
    // Clean up: this run's history folder, temp folders.
    const proj = path.join(os.homedir(), '.claude', 'projects', work.replace(/[^A-Za-z0-9]/g, '-'));
    fs.rmSync(proj, { recursive: true, force: true });
    // Removed on exit: stopped processes can still write into the data folder.
    process.on('exit', () => {
      fs.rmSync(work, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    });
    setTimeout(() => process.exit(results.every((r) => r.ok) ? 0 : 1), 3000);
  }
})();
