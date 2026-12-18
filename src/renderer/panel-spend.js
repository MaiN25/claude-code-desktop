'use strict';
/*
 * The info panel's money and limits: what each chat and helper job cost
 * (this chat, today, 7 and 30 days, with breakdowns and a week of bars),
 * the account and plan usage windows, and the status bar's usage segment.
 * Split from panel.js; the arithmetic is in spend.js, which is pure.
 */

/* ------------------------------- spend ------------------------------- */

/**
 * Record a charge: a chat turn on its chat, anything else on today (60 days
 * are kept). meta: { kind, model, chatKey, title, view } — `view` is a parked chat's
 * saved state, so a background chat's turns count towards its own total.
 */
function recordSpend(usd, usage, meta = {}) {
  if (!(usd > 0)) return;
  // A chat turn is in Claude Code's own cost records, which the days are
  // built from; only this run's part is kept here, until those records have it.
  if ((meta.kind || 'chat') === 'chat') {
    const holder = meta.view || state;
    holder.chatSpend = Spend.addToDay(holder.chatSpend, usd, usage, meta);
    return;
  }
  const today = dayKey();
  state.spend[today] = Spend.addToDay(state.spend[today], usd, usage, meta);
  const cutoff = dayKey(new Date(Date.now() - 60 * Format.DAY_MS));
  for (const key of Object.keys(state.spend)) if (key < cutoff) delete state.spend[key];
  bridge.setPrefs({ spend: state.spend });
}

/**
 * Count a finished turn's cost. Claude Code reports the chat's running total,
 * so the turn's share is the rise since the last report. `holder` is the
 * chat's state, on screen or parked; a parked chat's turn is counted when it
 * arrives and not again when replayed. Returns the share, or null without a cost.
 */
function applyTurnCost(holder, event, title) {
  if (typeof event.costUsd !== 'number') return null;
  const turnCost = Math.max(0, event.costUsd - (holder.lastCost || 0));
  holder.lastCost = event.costUsd;
  holder.totalCost = event.lifetimeCostUsd ?? event.costUsd;
  if (!event.spent) {
    recordSpend(turnCost, event.usage, {
      kind: 'chat', model: holder.model, chatKey: holder.activeSessionId ? chatKey(holder) : null, title, view: holder,
    });
    event.spent = true;
  }
  renderSpend();
  return turnCost;
}

const KIND_LABELS = { earlier: 'Not broken down (recorded earlier)', chat: 'Chats', review: 'Diff reviews', title: 'Chat titles', search: 'Search ranking', summary: 'Chat summaries', topic: 'New-task checks' };
const TOKEN_LABELS = [
  ['output', 'Output (what Claude writes)'],
  ['cacheWrite', 'Cache writes (new context)'],
  ['cacheRead', 'Cache reads (context re-read)'],
  ['input', 'Uncached input'],
  ['earlier', 'Not broken down (recorded earlier)'],
];

/** The breakdown under a spend row: by token type, by source, top chats, by model. */
function spendDetail(data, { chats = true } = {}) {
  const box = node('div', 'spend-detail');
  const section = (title, rows) => {
    const shown = rows.filter(([, usd]) => usd >= 0.0005).sort((a, b) => b[1] - a[1]);
    if (!shown.length) return;
    const h = node('div', 'spend-detail-title');
    h.textContent = title;
    box.appendChild(h);
    for (const [label, usd, extra, onClick] of shown) {
      const row = node(onClick ? 'button' : 'div', 'spend-detail-row');
      const name = node('span', 'spend-label');
      name.textContent = label;
      const value = node('span', 'spend-value');
      value.textContent = `${money(usd)}${data.usd ? ` · ${Math.round((usd / data.usd) * 100)}%` : ''}`;
      if (extra) row.title = extra;
      if (onClick) row.addEventListener('click', onClick);
      row.append(name, value);
      box.appendChild(row);
    }
  };
  section('By token type (estimated split)', TOKEN_LABELS.map(([k, label]) => [label, data.split?.[k] || 0, `${(data.tok?.[k] || 0).toLocaleString()} tokens`]));
  section('By source', Object.entries(data.kinds || {}).map(([k, usd]) => [KIND_LABELS[k] || k, usd]));
  if (chats) {
    section('Top chats', Object.entries(data.chats || {}).sort((a, b) => b[1].usd - a[1].usd).slice(0, 5).map(([key, c]) => [
      c.title || 'Untitled', c.usd, 'Open this chat', () => {
        const session = state.sessionsByKey.get(key);
        if (session) openSession(session);
      },
    ]));
  }
  section('By model', Object.entries(data.models || {}));
  if (!box.childElementCount) {
    const empty = node('div', 'muted small');
    empty.textContent = 'No breakdown recorded yet.';
    box.appendChild(empty);
  }
  return box;
}

const titleOf = (key) => state.sessionsByKey.get(key)?.title || 'Untitled';

/**
 * One day's spend: Claude Code's cost records for every chat, the app's own
 * helper jobs, and for today what open chats spent that is not in the
 * records yet (Claude Code writes them when a chat's process ends).
 */
function spendOn(date) {
  const key = dayKey(date);
  const live = key === dayKey()
    ? [state.chatSpend, ...[...state.views.values()].map((v) => v.saved.chatSpend)]
    : [];
  return Spend.mergeDays([Spend.fromRecords(state.history[key], titleOf), Spend.helpersOnly(state.spend[key]), ...live]);
}

/** Load spend history from Claude Code's records; cheap after the first time. */
let historyTimer = null;
function loadSpendHistory({ soon = false } = {}) {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(async () => {
    const r = await bridge.spendHistory();
    if (r.ok) {
      state.history = r.days || {};
      renderSpend();
    }
  }, soon ? 5000 : 0);
}

/** What the open chat cost before this run, from its own records. */
async function loadChatCost(profileId, sessionId) {
  state.chatBase = null;
  const r = await bridge.chatCost({ profileId, sessionId });
  if (r.ok && r.cost && state.activeSessionId === sessionId) {
    state.chatBase = Spend.fromRecords(r.cost);
    renderSpend();
  }
}

/** This chat, today, 7 and 30 days; click a row for its breakdown; a bar per day for the last week. */
function renderSpend() {
  dom.spend.innerHTML = '';
  const range = (n) => Spend.mergeDays(Array.from({ length: n }, (_, i) => spendOn(new Date(Date.now() - i * Format.DAY_MS))));
  const chat = Spend.mergeDays([state.chatBase, state.chatSpend]);
  chat.usd = Math.max(chat.usd, state.totalCost || 0);
  const rows = [
    ['This chat', chat, { chats: false }],
    ['Today', range(1)],
    ['Last 7 days', range(7)],
    ['Last 30 days', range(30)],
  ];
  for (const [label, data, opts] of rows) {
    const open = state.spendOpen === label;
    const row = node('button', `spend-row${open ? ' open' : ''}`);
    const name = node('span', 'spend-label');
    name.textContent = label;
    const value = node('span', 'spend-value');
    value.textContent = money(data.usd || 0);
    row.title = `${data.turns ? `${plural(data.turns, 'charge')}. ` : ''}Click for the breakdown`;
    row.addEventListener('click', () => {
      state.spendOpen = open ? null : label;
      renderSpend();
    });
    row.append(name, value);
    dom.spend.appendChild(row);
    if (open) dom.spend.appendChild(spendDetail(data, opts));
  }

  const week = [];
  for (let i = 6; i >= 0; i -= 1) {
    const date = new Date(Date.now() - i * Format.DAY_MS);
    week.push({ date, usd: spendOn(date).usd });
  }
  const top = Math.max(...week.map((d) => d.usd));
  if (top > 0) {
    const bars = node('div', 'spend-bars');
    for (const day of week) {
      const col = node('div', 'spend-col');
      const bar = node('span', 'spend-bar');
      bar.style.height = `${Math.max(2, Math.round((day.usd / top) * 100))}%`;
      col.title = `${day.date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}: ${money(day.usd)}`;
      const lab = node('span', 'spend-day');
      lab.textContent = day.date.toLocaleDateString(undefined, { weekday: 'narrow' });
      col.append(bar, lab);
      bars.appendChild(col);
    }
    dom.spend.appendChild(bars);
  }
}

/* ---------------------------- usage limits ---------------------------- */

// Marks a rate-limit event already counted, so a background chat's buffered copy is not applied twice.
const LIMIT_SEEN = Symbol('rateLimitSeen');

/**
 * A subscription's usage window changed. Limits belong to the account, so
 * they are kept per provider and shared by all of its chats:
 * `state.rateLimits[providerId][windowType]`.
 */
function handleRateLimit(event, profileId = currentProfileId()) {
  const limit = event?.limit;
  if (!limit || !profileId || event[LIMIT_SEEN]) return;
  event[LIMIT_SEEN] = true;
  state.rateLimits ||= {};
  const byType = (state.rateLimits[profileId] ||= {});
  byType[limit.type || 'unknown'] = { ...limit };
  renderRateLimit();
  // The event names one window; the plan reading fills in the rest.
  if (profileId === currentProfileId() && !state.replayingBuffer) refreshPlan({ minGapMs: PLAN_EVENT_GAP_MS });
}

/* ----------------------------- account and plan ----------------------------- */

/** How often the plan reading is refreshed after a turn or on attach, and at most on rate-limit events. */
const PLAN_EVERY_MS = 60_000;
const PLAN_EVENT_GAP_MS = 5_000;

/**
 * Read the open chat's account and its plan usage windows, kept per provider
 * in `state.plan[providerId]` ({ account, usage, at }). The windows also feed
 * `state.rateLimits`, so the status bar shows the closest one before any
 * rate-limit event. Throttled unless `force`; failures leave the last reading.
 */
async function refreshPlan({ force = false, minGapMs = PLAN_EVERY_MS } = {}) {
  const profileId = currentProfileId();
  const conversationId = state.conversationId;
  if (!profileId || !conversationId) return renderPlanPanel();
  state.plan ||= {};
  const held = (state.plan[profileId] ||= {});
  if (held.loading || (!force && held.at && Date.now() - held.at < minGapMs)) return renderPlanPanel();
  held.loading = true;
  held.at = Date.now();
  renderPlanPanel();
  const subscription = providerOf(profileId)?.type === 'claude-ai';
  try {
    const [account, usage] = await Promise.all([
      held.account && !force ? null : bridge.getAccount({ conversationId }),
      subscription ? bridge.getPlanUsage({ conversationId }) : null,
    ]);
    if (account?.ok && account.account) held.account = account.account;
    if (usage?.ok) {
      held.usage = usage.usage;
      held.read = true;
    }
    if (subscription && held.usage?.available) {
      state.rateLimits ||= {};
      state.rateLimits[profileId] = Spend.mergePlanLimits(state.rateLimits[profileId], held.usage);
    }
  } catch {
    /* unknown for now; the next refresh tries again */
  } finally {
    held.loading = false;
  }
  renderRateLimit();
}

/** The Account row and, on a subscription, the Plan usage bars, for the open chat's provider. */
function renderPlanPanel() {
  const row = document.getElementById('account-value');
  const list = document.getElementById('plan-usage');
  const profileId = currentProfileId();
  const held = state.plan?.[profileId];
  const text = Spend.accountText(held?.account);
  row.textContent = text || (state.conversationId ? '—' : 'Start a chat to see the account.');
  row.title = text || '';
  const subscription = providerOf(profileId)?.type === 'claude-ai';
  document.getElementById('plan-usage-box').hidden = !subscription;
  list.innerHTML = '';
  if (!subscription) return;
  const limits = Spend.planLimits(held?.usage);
  if (!limits.length) {
    const why = !state.conversationId
      ? 'Start a chat to see plan usage.'
      : !held?.read
        ? held?.loading ? 'Reading…' : 'Not read yet.'
        : held.usage?.available === false
          ? 'Plan limits do not apply to this sign-in.'
          : 'Plan usage is not available here.';
    list.innerHTML = `<div class="panel-empty">${escapeHtml(why)}</div>`;
    return;
  }
  const now = Date.now();
  for (const l of limits) {
    const item = node('div', `plan-window ${Spend.limitLevel(l)}`);
    const name = node('span');
    name.textContent = Spend.windowLabel(l);
    const pct = node('span', 'plan-pct');
    pct.textContent = l.status === 'rejected' ? 'limit reached' : `${Math.round(l.utilization * 100)}%`;
    const bar = node('div', 'plan-bar');
    const fill = node('span');
    fill.style.width = `${Math.min(100, l.utilization * 100)}%`;
    bar.appendChild(fill);
    const reset = node('span', 'plan-reset');
    const at = Spend.resetText(l.resetsAt, now);
    reset.textContent = at ? `resets ${at}` : '';
    item.append(name, pct, bar, reset);
    list.appendChild(item);
  }
}

/** The status bar's usage segment, for the open chat's provider; hidden off a subscription. */
function renderRateLimit() {
  renderPlanPanel();
  const box = document.getElementById('sl-limit');
  const profileId = currentProfileId();
  const summary = providerOf(profileId)?.type === 'claude-ai' ? Spend.limitSummary(state.rateLimits?.[profileId]) : null;
  box.hidden = !summary;
  box.classList.remove('warn', 'bad');
  if (!summary) return;
  if (summary.level !== 'ok') box.classList.add(summary.level);
  document.getElementById('sl-limit-text').textContent = summary.text;
  box.title = summary.title;
}

