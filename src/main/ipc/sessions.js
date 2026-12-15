'use strict';
/**
 * IPC for chat history: listing, replay, links between chats, search, spend,
 * fork, rename and delete, Claude Desktop's groups, and the helper sub-agents
 * that work on history (titles, summaries, diff review, search ranking, the
 * new-topic check).
 */

const path = require('node:path');
const profiles = require('../profiles');
const sessions = require('../sessions');
const links = require('../links');
const desktopGroups = require('../desktop-groups');
const subagents = require('../subagents');
const review = require('../review');
const notes = require('../notes');
const { dataDir } = require('../platform');
const { readJson, writeJson } = require('../json-file');
const { loadPrefs } = require('../prefs');
const { handle, fail, existingDir } = require('./common');

const SPEND_CACHE_FILE = () => path.join(dataDir(), 'spend-index.json');
const clip = (s, n) => String(s || '').slice(0, n);

function register({ send }) {
  handle('sessions:list', async (opts) => {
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
  let spendCache = null;
  handle('spend:history', async () => {
    spendCache ||= readJson(SPEND_CACHE_FILE(), null) || {};
    const days = await sessions.spendHistory(profiles.listProfiles().map((p) => p.id), { days: 31, cache: spendCache });
    try {
      writeJson(SPEND_CACHE_FILE(), spendCache);
    } catch {
      /* only a cache: the next listing parses the files again */
    }
    return { ok: true, days };
  });

  handle('spend:chat', async ({ profileId, sessionId }) => ({ ok: true, cost: await sessions.savedCostState(profileId, sessionId) }));

  handle('sessions:transcript', async ({ profileId, sessionId }) => ({ ok: true, turns: await sessions.transcript(profileId, sessionId) }));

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

  handle('sessions:tool-count', async ({ profileId, sessionId }) => ({ ok: true, count: await links.toolCount(profileId, sessionId) }));

  handle('sessions:subagents', async ({ profileId, sessionId }) => ({ ok: true, index: await sessions.subagentIndex(profileId, sessionId) }));

  handle('sessions:subagent-transcript', async ({ profileId, sessionId, agentId }) => ({
    ok: true,
    turns: await sessions.subagentTranscript(profileId, sessionId, agentId),
  }));

  /** S1 on demand: a one-line summary of a chat, cached. */
  handle('subagent:summarize', async ({ profileId, sessionId }) => {
    const excerpt = await sessions.openingExcerpt(profileId, sessionId, { maxChars: 4000 });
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

  /** S3 step 1: keyword search over listed chats, no model, no tokens. A newer search stops the one before. */
  let searchAbort = null;
  handle('sessions:search', async ({ term }) => {
    searchAbort?.abort();
    searchAbort = new AbortController();
    const signal = searchAbort.signal;
    const list = await sessions.listAll({ limit: 300 });
    const hits = await sessions.searchText(list, String(term || '').trim(), { signal });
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

  handle('sessions:locate', async ({ profileId, sessionId, role, text }) => ({ ok: true, found: await sessions.locate(profileId, sessionId, { role, text }) }));

  handle('sessions:fork', async ({ profileId, sessionId, upTo, title }) => {
    const result = await sessions.fork(profileId, sessionId, { upTo, title });
    return { ok: true, sessionId: result.sessionId };
  });

  handle('sessions:rename', async ({ profileId, sessionId, title }) => {
    await sessions.rename(profileId, sessionId, title);
    return { ok: true };
  });

  handle('sessions:delete', async ({ profileId, sessionId }) => {
    await sessions.remove(profileId, sessionId);
    return { ok: true };
  });
}

module.exports = { register };
