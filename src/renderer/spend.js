'use strict';
/*
 * Spend arithmetic for the info panel: what each day records, how a cost
 * splits across token types, and how subscription usage limits read. No
 * DOM, so the tests require it directly.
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

  // Format.DAY_MS, kept here because index.html loads format.js after this file.
  const DAY_MS = 86400000;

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

  /**
   * The figures in a context-usage report, or null without one. `max` is what
   * the bar is drawn against (the raw window first); `window` is the SDK's
   * own window, where auto-compact runs. The SDK reports camelCase; the
   * snake_case spelling is kept for an older agent-sdk.
   */
  function contextNumbers(usage) {
    if (!usage || usage.error) return null;
    const total = usage.totalTokens ?? usage.total_tokens ?? 0;
    const max = usage.rawMaxTokens ?? usage.raw_max_tokens ?? usage.maxTokens ?? usage.max_tokens ?? 1;
    const window = usage.maxTokens ?? usage.max_tokens ?? null;
    const pct = typeof usage.percentage === 'number' ? usage.percentage : Math.round((total / max) * 100);
    return { total, max, window, pct };
  }

  /* ----------------------------- usage limits ----------------------------- */

  /** What each subscription usage window is called in the status bar. */
  const LIMIT_LABELS = {
    five_hour: '5-hour',
    seven_day: 'Weekly',
    seven_day_opus: 'Weekly Opus',
    seven_day_sonnet: 'Weekly Sonnet',
    seven_day_oauth_apps: 'Weekly apps',
    seven_day_overage_included: 'Weekly incl. overage',
    overage: 'Overage',
  };
  const limitLabel = (type) => LIMIT_LABELS[type] || 'Usage';
  /** A window's own name first: per-model windows carry theirs. */
  const windowLabel = (limit) => limit?.label || limitLabel(limit?.type);

  /** A reset time in ms; the SDK sends epoch seconds, but take ms and ISO text too. */
  function resetMs(t) {
    if (typeof t === 'string' && t) {
      const ms = Date.parse(t);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    return typeof t === 'number' && t > 0 ? (t < 1e12 ? t * 1000 : t) : null;
  }

  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const clock = (d) => `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'am' : 'pm'}`;

  /** "3:40 pm" today, "Tue 9:00 am" within the week, else "Dec 20 9:00 am". Local time. */
  function resetText(at, now = Date.now()) {
    const ms = resetMs(at);
    if (ms == null) return '';
    const d = new Date(ms);
    const today = new Date(now);
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    if (sameDay) return clock(d);
    if (ms - now < 6 * DAY_MS) return `${DAYS[d.getDay()]} ${clock(d)}`;
    return `${MONTHS[d.getMonth()]} ${d.getDate()} ${clock(d)}`;
  }

  /** 'bad' once a limit is hit, 'warn' when the server warns or use is at 80% or more, else 'ok'. */
  function limitLevel(limit) {
    if (limit?.status === 'rejected') return 'bad';
    if (limit?.status === 'allowed_warning' || (typeof limit?.utilization === 'number' && limit.utilization >= 0.8)) return 'warn';
    return 'ok';
  }

  const LEVEL_RANK = { ok: 0, warn: 1, bad: 2 };
  const pct = (u) => `${Math.round(u * 100)}%`;

  /** One window as the tooltip lists it: "5-hour: 82% used, resets 3:40 pm". */
  function limitLine(limit, now) {
    const bits = [limit.status === 'rejected' ? 'limit reached' : typeof limit.utilization === 'number' ? `${pct(limit.utilization)} used` : limit.status === 'allowed_warning' ? 'nearing the limit' : 'within the limit'];
    const reset = resetText(limit.resetsAt, now);
    if (reset) bits.push(`resets ${reset}`);
    return `${windowLabel(limit)}: ${bits.join(', ')}`;
  }

  /**
   * The status bar's usage segment from the latest reading of each window
   * (`{ [type]: limit }`), or null when nothing useful is known. Shows the
   * window closest to its limit; the title lists them all. A window whose
   * reset time has passed is dropped: its reading no longer holds.
   */
  function limitSummary(byType, now = Date.now()) {
    const all = Object.values(byType || {}).filter((l) => l && !(resetMs(l.resetsAt) != null && resetMs(l.resetsAt) <= now));
    if (!all.length) return null;
    const score = (l) => LEVEL_RANK[limitLevel(l)] * 10 + (typeof l.utilization === 'number' ? l.utilization : -1);
    const top = [...all].sort((a, b) => score(b) - score(a))[0];
    const level = limitLevel(top);
    // Nothing to say about a window that is fine and gave no figure.
    if (level === 'ok' && typeof top.utilization !== 'number') return null;
    const reset = resetText(top.resetsAt, now);
    const what = level === 'bad' ? 'limit reached' : typeof top.utilization === 'number' ? pct(top.utilization) : 'near limit';
    let text = `${windowLabel(top)} ${what}${reset ? ` · resets ${reset}` : ''}`;
    const overage = all.find((l) => l.usingOverage);
    if (overage) text += ' · using overage';
    const lines = all.map((l) => limitLine(l, now));
    if (overage) {
      const until = resetText(overage.overageResetsAt, now);
      lines.push(`Using overage${until ? ` until ${until}` : ''}`);
    }
    return { text, level, title: lines.join('\n') };
  }

  /* ------------------------------ plan usage ------------------------------ */

  /**
   * The plan windows of a `/usage` reading (runner.js planUsageOf) as usage
   * limits, the shape rate-limit events have: utilization as a share (0-1),
   * the reset in ms. A window at 100% has its limit reached.
   */
  function planLimits(usage) {
    if (!usage?.available || !Array.isArray(usage.windows)) return [];
    return usage.windows
      .filter((w) => w && typeof w.utilization === 'number')
      .map((w) => ({
        type: w.type,
        label: w.name ? `Weekly ${w.name}` : null,
        status: w.utilization >= 100 ? 'rejected' : 'allowed',
        utilization: Math.round(Math.max(0, w.utilization) * 100) / 10000,
        resetsAt: resetMs(w.resetsAt),
      }));
  }

  /**
   * A provider's windows (`{ [type]: limit }`) with a plan reading laid over
   * them. Each window it reads is replaced by its figures; what only a
   * rate-limit event says (overage) is kept, and windows it does not list stay.
   */
  function mergePlanLimits(byType, usage) {
    const out = { ...(byType || {}) };
    for (const l of planLimits(usage)) out[l.type] = { ...(out[l.type] || {}), ...l };
    return out;
  }

  /** "max" or "Claude Max" → "Max". */
  function planName(plan) {
    const s = String(plan || '').replace(/^claude[\s_-]+/i, '').replace(/_/g, ' ').trim();
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  }

  const PROVIDER_NAMES = {
    firstParty: 'Anthropic API',
    bedrock: 'Amazon Bedrock',
    vertex: 'Google Vertex AI',
    foundry: 'Microsoft Foundry',
    anthropicAws: 'Anthropic on AWS',
    anthropicGoogleCloud: 'Anthropic on Google Cloud',
    mantle: 'Mantle',
    gateway: 'Gateway',
  };
  const providerName = (p) => PROVIDER_NAMES[p] || (p ? String(p) : '');

  /**
   * The info panel's Account row: "Max · you@example.com · Org" on a
   * subscription, else the API backend ("Amazon Bedrock"), with an email
   * or organization when that backend has one. Null when nothing is known.
   */
  function accountText(account) {
    if (!account) return null;
    const plan = planName(account.plan);
    const who = [account.email, account.organization].filter(Boolean);
    const lead = plan || (account.provider && account.provider !== 'firstParty' ? providerName(account.provider) : who.length ? '' : providerName(account.provider));
    const parts = [lead, ...who].filter(Boolean);
    return parts.length ? parts.join(' · ') : null;
  }

  return { WEIGHT, splitCost, addToDay, mergeDays, tokensOf, cacheTtlMs, cacheExpired, fromRecords, helpersOnly, contextNumbers, limitLabel, windowLabel, resetText, limitLevel, limitSummary, planLimits, mergePlanLimits, planName, providerName, accountText };
});
