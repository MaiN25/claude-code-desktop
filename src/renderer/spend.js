'use strict';
/*
 * Spend arithmetic for the info panel: what each day records, and how a cost
 * splits across token types. No DOM, so the tests require it directly.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Spend = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * Price of each token type relative to uncached input, the same for every
   * current Claude model: output 5x, a cache write 1.25x, a cache read 0.1x.
   * Claude Code reports a turn's total cost, not its parts, so the split is
   * an estimate from these ratios.
   */
  const WEIGHT = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };

  const tokensOf = (usage) => ({
    input: usage?.input_tokens || 0,
    cacheRead: usage?.cache_read_input_tokens || 0,
    cacheWrite: usage?.cache_creation_input_tokens || 0,
    output: usage?.output_tokens || 0,
  });

  /** A cost split across token types by their tokens times relative price. */
  function splitCost(usd, tok) {
    const parts = {};
    let total = 0;
    for (const k of Object.keys(WEIGHT)) {
      parts[k] = (tok?.[k] || 0) * WEIGHT[k];
      total += parts[k];
    }
    for (const k of Object.keys(parts)) parts[k] = total ? (usd * parts[k]) / total : 0;
    return parts;
  }

  // `earlier` holds spend recorded before the breakdown existed, so the parts still add up to the total.
  const emptyDay = () => ({ usd: 0, turns: 0, input: 0, output: 0, tok: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, split: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, earlier: 0 }, kinds: {}, models: {}, chats: {} });

  const MAX_CHATS_PER_DAY = 40;

  /**
   * Add one charge to a day. meta: { kind: 'chat'|'review'|'title'|'search'|
   * 'summary', model, chatKey, title }.
   */
  function addToDay(day, usd, usage, meta = {}) {
    const legacy = day && !day.split ? day.usd || 0 : 0;
    const d = { ...emptyDay(), ...(day || {}) };
    d.tok = { ...emptyDay().tok, ...(d.tok || {}) };
    d.split = { ...emptyDay().split, ...(d.split || {}) };
    d.kinds = { ...(d.kinds || {}) };
    if (legacy) {
      d.split.earlier += legacy;
      d.kinds.earlier = (d.kinds.earlier || 0) + legacy;
    }
    d.models = { ...(d.models || {}) };
    d.chats = { ...(d.chats || {}) };
    const tok = tokensOf(usage);
    d.usd += usd;
    d.turns += 1;
    d.input += tok.input + tok.cacheRead + tok.cacheWrite;
    d.output += tok.output;
    for (const k of Object.keys(tok)) d.tok[k] += tok[k];
    const kind = meta.kind || 'chat';
    // Charges with no usage (the app's own helper jobs) count as input.
    const split = usage ? splitCost(usd, tok) : { input: usd, cacheRead: 0, cacheWrite: 0, output: 0 };
    for (const k of Object.keys(split)) d.split[k] += split[k];
    d.kinds[kind] = (d.kinds[kind] || 0) + usd;
    if (meta.model) d.models[meta.model] = (d.models[meta.model] || 0) + usd;
    if (meta.chatKey) {
      const c = d.chats[meta.chatKey] || { usd: 0, title: '' };
      d.chats[meta.chatKey] = { usd: c.usd + usd, title: meta.title || c.title };
      const keys = Object.keys(d.chats);
      if (keys.length > MAX_CHATS_PER_DAY) {
        keys.sort((a, b) => d.chats[a].usd - d.chats[b].usd);
        for (const k of keys.slice(0, keys.length - MAX_CHATS_PER_DAY)) delete d.chats[k];
      }
    }
    return d;
  }

  /** Several days summed into one, for "last 7 days" and the like. */
  function mergeDays(days) {
    let out = emptyDay();
    for (const d of days) {
      if (!d) continue;
      out.usd += d.usd || 0;
      out.turns += d.turns || 0;
      for (const k of Object.keys(out.tok)) out.tok[k] += d.tok?.[k] || 0;
      for (const k of Object.keys(out.split)) out.split[k] += d.split?.[k] || 0;
      // Days recorded before the breakdown existed show as "earlier".
      if (!d.split) out.split.earlier += d.usd || 0;
      for (const [k, v] of Object.entries(d.kinds || {})) out.kinds[k] = (out.kinds[k] || 0) + v;
      if (!d.kinds) out.kinds.earlier = (out.kinds.earlier || 0) + (d.usd || 0);
      for (const [k, v] of Object.entries(d.models || {})) out.models[k] = (out.models[k] || 0) + v;
      for (const [k, v] of Object.entries(d.chats || {})) {
        const c = out.chats[k] || { usd: 0, title: '' };
        out.chats[k] = { usd: c.usd + v.usd, title: v.title || c.title };
      }
    }
    return out;
  }

  /**
   * How long Claude Code keeps a chat's prompt cache: an hour on a Claude
   * subscription, five minutes on an API key, a cloud or a gateway.
   */
  const cacheTtlMs = (providerType) => (providerType === 'claude-ai' ? 60 : 5) * 60_000;

  /** Has the cache expired since the chat was last active? */
  const cacheExpired = ({ lastActivity, providerType, now = Date.now() }) =>
    Boolean(lastActivity) && now - lastActivity > cacheTtlMs(providerType);

  /**
   * A day (or a chat) from Claude Code's own cost records, in the same shape
   * as addToDay's: each model's cost split by its own token counts.
   */
  function fromRecords(rec, titleOf = () => '') {
    const d = emptyDay();
    if (!rec) return d;
    d.usd = rec.usd || 0;
    d.kinds.chat = d.usd;
    for (const k of Object.keys(d.tok)) d.tok[k] = rec.tok?.[k] || 0;
    let splitUsd = 0;
    for (const [model, t] of Object.entries(rec.modelTok || {})) {
      const parts = splitCost(t.usd || 0, t);
      for (const k of Object.keys(parts)) d.split[k] += parts[k];
      splitUsd += t.usd || 0;
    }
    // Cost no model accounts for (rounding, older records) counts as input.
    if (d.usd - splitUsd > 0.0005) d.split.input += d.usd - splitUsd;
    d.models = { ...(rec.models || {}) };
    for (const [key, usd] of Object.entries(rec.chats || {})) d.chats[key] = { usd, title: titleOf(key) };
    return d;
  }

  /** Only the app's own helper jobs from a day the app recorded; chats come from Claude Code's records. */
  function helpersOnly(day) {
    if (!day?.kinds) return null;
    const d = emptyDay();
    for (const [k, usd] of Object.entries(day.kinds)) {
      if (k === 'chat' || k === 'earlier') continue;
      d.kinds[k] = usd;
      d.usd += usd;
      d.split.input += usd;
    }
    return d.usd ? d : null;
  }

  return { WEIGHT, splitCost, addToDay, mergeDays, tokensOf, cacheTtlMs, cacheExpired, fromRecords, helpersOnly };
});
