'use strict';
/*
 * The account and plan usage behind the info panel: accountOf and
 * planUsageOf cut the SDK's answers to what the panel shows, the
 * Conversation methods feature-detect the SDK calls, conv:account and
 * conv:usage pass them through, and the Spend helpers turn the windows into
 * the limits the status bar reads.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-plan-usage-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;

const handlers = new Map();
const fakeElectron = { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } };
const load = Module._load;
Module._load = function loadWithFakeElectron(request, ...rest) {
  return request === 'electron' ? fakeElectron : load.call(this, request, ...rest);
};

const { Conversation } = require('../src/main/runner');
const { accountOf, planUsageOf } = require('../src/main/sdk-shapes');
const Spend = require('../src/renderer/spend');

const conversations = new Map();
require('../src/main/ipc/conv').register({ conversations, send() {} });

function chatWith(query) {
  const c = new Conversation({ profileId: 'ai', cwd: data, emit() {} });
  c.query = query;
  return c;
}

const USAGE = {
  session: { total_cost_usd: 1.5, model_usage: {} },
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 42, utilization_precise: 41.6, resets_at: '2026-12-15T18:00:00Z' },
    seven_day: { utilization: 81, resets_at: '2026-12-19T09:00:00Z' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: null, resets_at: null },
    model_scoped: [{ display_name: 'Fable', utilization: 100, resets_at: '2026-12-19T09:00:00Z' }, { display_name: '', utilization: 3 }],
    extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 10, utilization: 20 },
  },
  behaviors: null,
};

test('accountOf keeps who and which plan, never token or key sources', () => {
  const a = accountOf({ email: 'me@example.com', organization: 'Org', subscriptionType: 'max', tokenSource: 'claude.ai', apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' });
  assert.deepEqual(a, { email: 'me@example.com', organization: 'Org', plan: 'max', provider: 'firstParty' });
  assert.deepEqual(accountOf({ apiProvider: 'bedrock' }), { email: null, organization: null, plan: null, provider: 'bedrock' });
  assert.equal(accountOf(null), null);
});

test('planUsageOf keeps only the windows with a figure, per-model ones named', () => {
  const u = planUsageOf(USAGE);
  assert.equal(u.available, true);
  assert.equal(u.plan, 'max');
  assert.deepEqual(u.windows, [
    { type: 'five_hour', name: null, utilization: 41.6, resetsAt: '2026-12-15T18:00:00Z' },
    { type: 'seven_day', name: null, utilization: 81, resetsAt: '2026-12-19T09:00:00Z' },
    { type: 'model:Fable', name: 'Fable', utilization: 100, resetsAt: '2026-12-19T09:00:00Z' },
  ]);
  assert.ok(!JSON.stringify(u).includes('total_cost_usd'));
  assert.deepEqual(planUsageOf({ subscription_type: null, rate_limits_available: false, rate_limits: null }), { available: false, plan: null, windows: [] });
  assert.equal(planUsageOf(undefined), null);
});

test('the Conversation methods feature-detect the SDK and degrade to null', async () => {
  assert.equal(await chatWith({}).accountInfo(), null);
  assert.equal(await chatWith({}).planUsage(), null);
  assert.equal(await chatWith(null).planUsage(), null);
  const failing = chatWith({
    accountInfo: async () => { throw new Error('no'); },
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { throw new Error('no'); },
  });
  assert.equal(await failing.accountInfo(), null);
  assert.equal(await failing.planUsage(), null);

  const asked = [];
  const query = {
    accountInfo: async () => ({ email: 'me@example.com', subscriptionType: 'pro', apiProvider: 'firstParty' }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts) {
      asked.push([this === query, opts]);
      return Promise.resolve(USAGE);
    },
  };
  const c = chatWith(query);
  assert.equal((await c.accountInfo()).plan, 'pro');
  assert.equal((await c.planUsage()).windows.length, 3);
  assert.deepEqual(asked, [[true, { skipBehaviors: true }]]);
});

test('conv:account and conv:usage answer for the named chat', async () => {
  conversations.set('c1', { accountInfo: async () => ({ email: 'a@b.c' }), planUsage: async () => ({ available: false, windows: [] }) });
  try {
    assert.deepEqual(await handlers.get('conv:account')(null, { conversationId: 'c1' }), { ok: true, account: { email: 'a@b.c' } });
    assert.deepEqual(await handlers.get('conv:usage')(null, { conversationId: 'c1' }), { ok: true, usage: { available: false, windows: [] } });
    assert.equal((await handlers.get('conv:usage')(null, { conversationId: 'gone' })).ok, false);
  } finally {
    conversations.delete('c1');
  }
});

test('planLimits reads the windows as usage limits, in shares and ms', () => {
  const limits = Spend.planLimits(planUsageOf(USAGE));
  assert.deepEqual(limits.map((l) => [l.type, l.label, l.status, l.utilization]), [
    ['five_hour', null, 'allowed', 0.416],
    ['seven_day', null, 'allowed', 0.81],
    ['model:Fable', 'Weekly Fable', 'rejected', 1],
  ]);
  assert.equal(limits[0].resetsAt, Date.parse('2026-12-15T18:00:00Z'));
  assert.equal(Spend.windowLabel(limits[2]), 'Weekly Fable');
  assert.equal(Spend.windowLabel(limits[1]), 'Weekly');
  assert.deepEqual(Spend.planLimits({ available: false, windows: [{ type: 'five_hour', utilization: 5 }] }), []);
  assert.deepEqual(Spend.planLimits(null), []);
});

test('mergePlanLimits lays a plan reading over rate-limit events, keeping overage', () => {
  const before = {
    five_hour: { type: 'five_hour', status: 'allowed_warning', utilization: 0.3, resetsAt: 1, usingOverage: true },
    overage: { type: 'overage', status: 'allowed', utilization: 0.1 },
  };
  const after = Spend.mergePlanLimits(before, planUsageOf(USAGE));
  assert.equal(after.five_hour.utilization, 0.416);
  assert.equal(after.five_hour.usingOverage, true);
  assert.equal(after.overage, before.overage);
  assert.ok(after.seven_day && after['model:Fable']);
  assert.equal(before.five_hour.utilization, 0.3);
  // The status bar picks the window closest to its limit, before any event.
  const now = Date.parse('2026-12-15T12:00:00Z');
  const summary = Spend.limitSummary(Spend.mergePlanLimits(null, planUsageOf(USAGE)), now);
  assert.equal(summary.level, 'bad');
  assert.match(summary.text, /^Weekly Fable limit reached/);
  assert.match(summary.title, /5-hour: 42% used/);
});

test('accountText reads as plan, email and organization, or the backend', () => {
  assert.equal(Spend.accountText({ plan: 'max', email: 'me@example.com', organization: 'Org', provider: 'firstParty' }), 'Max · me@example.com · Org');
  assert.equal(Spend.accountText({ plan: 'Claude Pro', email: 'me@example.com', provider: 'firstParty' }), 'Pro · me@example.com');
  assert.equal(Spend.accountText({ provider: 'bedrock' }), 'Amazon Bedrock');
  assert.equal(Spend.accountText({ provider: 'gateway', email: 'me@example.com' }), 'Gateway · me@example.com');
  assert.equal(Spend.accountText({ provider: 'firstParty' }), 'Anthropic API');
  assert.equal(Spend.accountText({}), null);
  assert.equal(Spend.accountText(null), null);
  assert.equal(Spend.planName('max_20x'), 'Max 20x');
});
