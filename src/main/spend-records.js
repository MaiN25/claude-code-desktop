'use strict';
/**
 * Spend read from Claude Code's own cost records in chat history files.
 *
 * This lived in sessions.js beside SDK wrapping and transcript replay, which
 * share nothing with it, and it had two hand-written scanners for the same
 * records. Here one scanner (`costStateLines`) feeds all of it: per-day spend
 * for the spend panel, one chat's spend, and the saved total a resumed run
 * subtracts.
 *
 * A cost record is a `{"type":"cost-state", totalCostUSD, modelUsage}` line,
 * cumulative for the chat. It has no timestamp of its own, so it is dated by
 * the entry before it. A /clear starts the totals over.
 */

const fs = require('node:fs');
const profiles = require('./profiles-store');
const { dayKey } = require('../renderer/format');
const { transcriptIndex, transcriptFile } = require('./transcript-io');

const COST_STATE = '"type":"cost-state"';

const transcriptPath = (profileId, sessionId) => transcriptFile(profiles.configDirFor(profileId), sessionId);

/**
 * Each line of a history file's text that holds a cost record, unparsed, with
 * the last timestamp written before it (or null).
 * @param {string} text
 * @returns {Generator<{ line: string, ts: string | null }>}
 */
function* costStateLines(text) {
  let at = 0;
  for (;;) {
    at = text.indexOf(COST_STATE, at);
    if (at < 0) return;
    const start = text.lastIndexOf('\n', at) + 1;
    let end = text.indexOf('\n', at);
    if (end < 0) end = text.length;
    const tsAt = text.lastIndexOf('"timestamp":"', start);
    const ts = tsAt >= 0 ? text.slice(tsAt + 13, text.indexOf('"', tsAt + 13)) : null;
    at = end;
    yield { line: text.slice(start, end), ts };
  }
}

/**
 * The running cost total Claude Code saved in a chat's history file: the
 * last record's total, whatever chat wrote it. A resumed chat's totals start
 * from it, so the app subtracts it to get what this run spent; without that,
 * the first turn after reopening a chat was counted as costing everything the
 * chat ever cost.
 */
async function savedCostTotal(profileId, sessionId) {
  const file = transcriptPath(profileId, sessionId);
  if (!file) return 0;
  try {
    let last = null;
    for (const { line } of costStateLines(await fs.promises.readFile(file, 'utf8'))) last = line;
    if (last === null) return 0;
    return Number(JSON.parse(last).totalCostUSD) || 0;
  } catch {
    return 0;
  }
}

const MODEL_FIELDS = { input: 'inputTokens', cacheRead: 'cacheReadInputTokens', cacheWrite: 'cacheCreationInputTokens', output: 'outputTokens' };

/** A timestamp's local day, the same key the renderer's spend panel uses. */
const localDay = (iso) => dayKey(iso ? new Date(iso) : undefined);

const emptyTokens = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const emptyModelTokens = () => ({ ...emptyTokens(), usd: 0 });
/** Spend for a day, or a sum of days: dollars, dollars per model, tokens, tokens and dollars per model. */
const emptyDay = () => ({ usd: 0, models: {}, tok: emptyTokens(), modelTok: {} });

/** Add one day's spend into a sum (made by emptyDay). Returns the sum. */
function addDay(sum, day) {
  sum.usd += day.usd;
  for (const [m, v] of Object.entries(day.models)) sum.models[m] = (sum.models[m] || 0) + v;
  for (const k of Object.keys(sum.tok)) sum.tok[k] += day.tok[k];
  for (const [m, t] of Object.entries(day.modelTok)) {
    const o = (sum.modelTok[m] ||= emptyModelTokens());
    for (const k of Object.keys(o)) o[k] += t[k];
  }
  return sum;
}

/**
 * The cost records in one history file, as spend per day. Claude Code writes
 * a cumulative record (total, and per model its tokens and cost) at points
 * such as a process exiting; the growth between two records is charged to
 * the day of the later one. Records copied in from another chat (a fork
 * carries its parent's) are skipped by their session id.
 */
function costDaysOf(text, sessionId) {
  const days = {};
  let prev = { total: 0, models: {} };
  for (const { line, ts } of costStateLines(text)) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.sessionId && rec.sessionId !== sessionId) continue;
    const total = Number(rec.totalCostUSD) || 0;
    // A /clear starts the totals over: the record is then all new.
    const reset = total < prev.total;
    const base = reset ? { total: 0, models: {} } : prev;
    const usd = total - base.total;
    if (usd > 0.000001) {
      const day = (days[localDay(ts)] ||= emptyDay());
      day.usd += usd;
      for (const [model, m] of Object.entries(rec.modelUsage || {})) {
        const was = base.models[model] || {};
        const cost = (Number(m.costUSD) || 0) - (Number(was.costUSD) || 0);
        if (cost > 0) day.models[model] = (day.models[model] || 0) + cost;
        const mt = (day.modelTok[model] ||= emptyModelTokens());
        mt.usd += Math.max(0, cost);
        for (const [k, f] of Object.entries(MODEL_FIELDS)) {
          const n = Math.max(0, (Number(m[f]) || 0) - (Number(was[f]) || 0));
          day.tok[k] += n;
          mt[k] += n;
        }
      }
    }
    prev = { total, models: rec.modelUsage || {} };
  }
  return days;
}

/**
 * A chat's spend so far, for "This chat" before a turn has run: the sum of
 * its days, so growth before a /clear still counts (unlike savedCostTotal).
 */
async function savedCostState(profileId, sessionId) {
  const file = transcriptPath(profileId, sessionId);
  if (!file) return null;
  try {
    const days = costDaysOf(await fs.promises.readFile(file, 'utf8'), sessionId);
    return Object.values(days).reduce(addDay, emptyDay());
  } catch {
    return null;
  }
}

/**
 * Spend per day over the last `days` days, for every chat of the given
 * providers, from Claude Code's own cost records. `cache` (path -> { size,
 * mtimeMs, sessionId, days }) is reused for unchanged files and updated.
 */
async function spendHistory(profileIds, { days = 30, cache = {} } = {}) {
  const since = Date.now() - days * 86400000;
  const result = {};
  const seen = new Set();
  // Providers sharing one config folder share one history: count it once.
  for (const profileId of profiles.uniqueByConfigDir(profileIds)) {
    for (const [sessionId, file] of transcriptIndex(profiles.configDirFor(profileId))) {
      let st;
      try {
        st = await fs.promises.stat(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < since) continue;
      seen.add(file);
      let entry = cache[file];
      if (!entry || entry.size !== st.size || entry.mtimeMs !== st.mtimeMs) {
        let text = '';
        try {
          text = await fs.promises.readFile(file, 'utf8');
        } catch {
          continue;
        }
        entry = { size: st.size, mtimeMs: st.mtimeMs, days: costDaysOf(text, sessionId) };
        cache[file] = entry;
      }
      const key = `${profileId}:${sessionId}`;
      for (const [day, d] of Object.entries(entry.days)) {
        const out = (result[day] ||= { ...emptyDay(), chats: {} });
        addDay(out, d);
        out.chats[key] = (out.chats[key] || 0) + d.usd;
      }
    }
  }
  for (const file of Object.keys(cache)) if (!seen.has(file)) delete cache[file];
  return result;
}

module.exports = { costDaysOf, savedCostState, savedCostTotal, spendHistory };
