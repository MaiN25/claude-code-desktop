'use strict';
/**
 * IPC for chat history: listing, replay, links between chats, search, spend,
 * fork, rename and delete, Claude Desktop's groups, and the helper sub-agents
 * that work on history (titles, summaries, diff review, search ranking, the
 * new-topic check).
 */

const path = require('node:path');
const profiles = require('../profiles-store');
const sessions = require('../sessions');
const sessionSearch = require('../session-search');
const spendRecords = require('../spend-records');
const links = require('../links');
const desktopGroups = require('../desktop-groups');
const subagents = require('../subagents');
const review = require('../review');
const pipeline = require('../review-pipeline');
const notes = require('../notes');
const chatNames = require('../chat-names');
const { dataDir } = require('../platform');
const { cachedJson } = require('../json-file');
const { loadPrefs, savePrefs } = require('../prefs');
const { handle, fail, existingDir, str, maybeStr, oneOf } = require('./common');

const SPEND_CACHE_FILE = () => path.join(dataDir(), 'spend-index.json');
const clip = (s, n) => String(s || '').slice(0, n);
const TITLE_MAX = 1000;

/** `handle` for a channel about one saved chat: both ids must be short text. */
const onChat = (channel, fn) =>
  handle(channel, (payload) => (str(payload.profileId) && str(payload.sessionId) ? fn(payload) : { ok: false, error: 'No chat named.' }));

/**
 * The app used to keep its own archive list in prefs. Move each entry onto the
 * SDK's flag once, then stop using the list: only entries that failed for a
 * reason other than a missing chat stay, to be tried again next time.
 */
async function migrateOldArchive() {
  const old = loadPrefs().archived;
  if (!Array.isArray(old) || !old.length) return;
  try {
    savePrefs({ archived: await sessions.migrateArchived(old) });
  } catch (err) {
    console.error('[sessions] archive migration failed:', err.message);
  }
}

function register({ conversations, send }) {
  handle('sessions:list', async (opts) => {
    await migrateOldArchive();
    const list = notes.applyNotes(await sessions.listAll(opts));
    if (loadPrefs().autoTitles !== false) {
      notes.titleUntitled(list, {
        onTitled: (r) => {
          send('spend', { usd: r.costUsd });
          send('sessions:changed');
        },
      });
    }
    return { ok: true, sessions: list };
  });

  handle('desktop:groups', () => {
    try {
      return { ok: true, groups: desktopGroups.readDesktopGroups() };
    } catch (err) {
      console.error('[desktop-groups]', err.message);
      return fail(err);
    }
  });

  /** Spend per day from Claude Code's own cost records, with a cache of parsed files. */
  // Only a cache: if it cannot be saved, the next listing parses the files again.
  const spendCache = cachedJson(SPEND_CACHE_FILE, () => ({}));
  handle('spend:history', async () => {
    const days = await spendRecords.spendHistory(profiles.listProfiles().map((p) => p.id), { days: 31, cache: spendCache.get() });
    spendCache.update();
    return { ok: true, days };
  });

  onChat('spend:chat', async ({ profileId, sessionId }) => ({ ok: true, cost: await spendRecords.savedCostState(profileId, sessionId) }));

  onChat('sessions:transcript', async ({ profileId, sessionId }) => ({ ok: true, turns: await sessions.transcript(profileId, sessionId) }));

  /**
   * Parent/child session links for every profile. Kept separate from
   * `sessions:list` so the sidebar paints immediately and re-nests once the
   * transcript scan (a couple of seconds cold, cached after) returns.
   */
  handle('sessions:tree', async () => {
    const tree = { parents: [], childToParent: [], liveStatus: [] };
    for (const profileId of profiles.uniqueByConfigDir(profiles.listProfiles().map((p) => p.id))) {
      try {
        const list = await sessions.listForProfile(profileId, { limit: 300 });
        const result = await links.hierarchy(profileId, list);
        for (const parent of result.parents) tree.parents.push({ profileId, ...parent });
        for (const pair of result.childToParent) tree.childToParent.push({ profileId, ...pair });
        for (const live of result.liveStatus) tree.liveStatus.push({ profileId, ...live });
      } catch (err) {
        console.error(`[tree] ${profileId} failed:`, err.message);
      }
    }
    return { ok: true, tree };
  });

  onChat('sessions:tool-count', async ({ profileId, sessionId }) => ({ ok: true, count: await links.toolCount(profileId, sessionId) }));

  onChat('sessions:subagents', async ({ profileId, sessionId }) => ({ ok: true, index: await sessions.subagentIndex(profileId, sessionId) }));

  onChat('sessions:subagent-transcript', async ({ profileId, sessionId, agentId }) =>
    (str(agentId) ? { ok: true, turns: await sessions.subagentTranscript(profileId, sessionId, agentId) } : { ok: false, error: 'No subsession named.' }));

  /** S1 on demand: a one-line summary of a chat, cached. */
  onChat('subagent:summarize', async ({ profileId, sessionId }) => {
    const excerpt = await sessionSearch.openingExcerpt(profileId, sessionId, { maxChars: 4000 });
    if (!excerpt) return { ok: false, error: 'Nothing to summarize in this chat yet.' };
    const r = await subagents.titleChat({ profileId, excerpt });
    notes.saveNote(`${profileId}:${sessionId}`, { title: r.title, summary: r.summary });
    return { ok: true, ...r };
  });

  /** S2: a read-only review of one diff, run in the chat's folder. */
  let reviews = null;
  handle('subagent:review', async ({ profileId, cwd, filePath, diff, snippets, whole, fresh }) => {
    reviews ||= review.reviewCache(path.join(dataDir(), 'reviews.json'));
    const full = String(diff);
    const text = full.slice(0, 40_000);
    const dir = existingDir(cwd);
    const excerpt = whole ? '' : review.excerptFor(filePath, dir, Array.isArray(snippets) ? snippets : []);
    // Keyed on the whole diff and the file around it: the same change reviewed
    // again costs nothing, but a change to the code around it is reviewed anew.
    const key = `${full}\0${excerpt}`;
    const cached = fresh ? null : reviews.get(filePath, key);
    if (cached) return { ok: true, text: cached.text, costUsd: 0, partial: Boolean(cached.partial), cached: true };
    const r = await subagents.reviewDiff({ profileId, cwd: dir, filePath, diff: text, excerpt, whole: Boolean(whole) });
    if (r.text && !r.partial) reviews.set(filePath, key, { text: r.text, costUsd: r.costUsd });
    return { ok: true, ...r };
  });

  /** `/review` step 1: what would be reviewed and a rough price. No model, no tokens. */
  handle('review:prepare', async ({ cwd }) => {
    const d = await pipeline.collectDiff(existingDir(cwd));
    if (!d.ok) return { ok: false, error: d.error };
    reviews ||= review.reviewCache(path.join(dataDir(), 'reviews.json'));
    const cached = reviews.get('pipeline', d.diff);
    return {
      ok: true, files: d.files, chars: d.chars, source: d.source,
      chunks: d.chunks.length, skipped: d.skipped.length, oversized: d.oversized.length,
      maxChunks: pipeline.MAX_CHUNKS, chunkChars: pipeline.CHUNK_CHARS,
      estimate: pipeline.estimateTotal(d.chunks), cached: Boolean(cached),
      passes: pipeline.PASSES.map(({ id, name, model }) => ({ id, name, model })),
    };
  });

  /** `/review` step 2: three read-only passes over the diff, grouped by agreement. The same diff is never run twice unless `fresh`. */
  let pipelineRunning = false;
  handle('review:run', async ({ profileId, cwd, fresh }) => {
    if (pipelineRunning) return { ok: false, error: 'A review is already running.' };
    const dir = existingDir(cwd);
    const d = await pipeline.collectDiff(dir);
    if (!d.ok) return { ok: false, error: d.error };
    reviews ||= review.reviewCache(path.join(dataDir(), 'reviews.json'));
    const cached = fresh ? null : reviews.get('pipeline', d.diff);
    if (cached) return { ok: true, text: cached.text, costUsd: 0, cached: true, passes: cached.passes };
    pipelineRunning = true;
    try {
      const r = await pipeline.runPipeline({
        ...d,
        onProgress: (p) => send('review:progress', p),
        runPass: ({ pass, prompt }) => subagents.reviewPass({ profileId: profileId || 'ai', cwd: dir, pass, prompt }),
      });
      // Only a run where every pass finished is kept; a cut or failed one is paid for again on retry.
      if (r.ok && !/Possibly cut short|Failed:/.test(r.text)) reviews.set('pipeline', d.diff, { text: r.text, costUsd: r.costUsd, passes: r.passes });
      return r;
    } finally {
      pipelineRunning = false;
    }
  });

  /** S3 step 1: keyword search over listed chats, no model, no tokens. A newer search stops the one before. */
  let searchAbort = null;
  handle('sessions:search', async ({ term }) => {
    searchAbort?.abort();
    searchAbort = new AbortController();
    const signal = searchAbort.signal;
    const list = await sessions.listAll({ limit: 300 });
    const hits = await sessionSearch.searchText(list, String(term || '').trim(), { signal });
    return { ok: !signal.aborted, hits };
  });

  /** S3 step 2: a Haiku sub-agent ranks the keyword hits for a question. */
  handle('subagent:rank', async ({ profileId, question, candidates }) => ({
    ok: true,
    ...(await subagents.rankSearch({ profileId: profileId || 'ai', question, candidates: (Array.isArray(candidates) ? candidates : []).slice(0, 30) })),
  }));

  handle('subagent:topic', async ({ profileId, title, recent, next }) => ({
    ok: true,
    ...(await subagents.topicCheck({ profileId: profileId || 'ai', title: clip(title, 200), recent: clip(recent, 1500), next: clip(next, 800) })),
  }));

  onChat('sessions:locate', async ({ profileId, sessionId, role, text }) => {
    if (!oneOf(role, ['user', 'assistant']) || str(text, 1_000_000) === undefined) return { ok: false, error: 'No message to find.' };
    return { ok: true, found: await sessionSearch.locate(profileId, sessionId, { role, text }) };
  });

  onChat('sessions:fork', async ({ profileId, sessionId, upTo, title }) => {
    if (!maybeStr(upTo) || !maybeStr(title, TITLE_MAX)) return { ok: false, error: 'Fork at a message, with a short title.' };
    const result = await sessions.fork(profileId, sessionId, { upTo, title });
    return { ok: true, sessionId: result.sessionId };
  });

  onChat('sessions:rename', async ({ profileId, sessionId, title }) => {
    if (!str(title, TITLE_MAX)) return { ok: false, error: `A title is 1 to ${TITLE_MAX} characters.` };
    // A running chat is renamed in Claude Code too, so other sessions see the same name.
    await chatNames.renameChat({ conversations, profileId, sessionId, title });
    return { ok: true };
  });

  onChat('sessions:archive', async ({ profileId, sessionId, archived }) => {
    await sessions.setArchived(profileId, sessionId, archived !== false);
    return { ok: true };
  });

  onChat('sessions:delete', async ({ profileId, sessionId }) => {
    await sessions.remove(profileId, sessionId);
    return { ok: true };
  });
}

module.exports = { register };
