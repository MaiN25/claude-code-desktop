'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { explainFailure, resultErrorText, retryNoticeText, STARTUP_FAILURES, API_ERRORS } = require('../src/main/failures');

/** The members of a string-literal union type in the SDK's typings. */
function unionOf(name) {
  const dts = fs.readFileSync(path.join(__dirname, '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.d.ts'), 'utf8');
  const match = new RegExp(`export declare type ${name} = ([^;]+);`).exec(dts);
  assert.ok(match, `${name} is in sdk.d.ts`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('every startup failure reason the SDK knows has a message', () => {
  for (const code of unionOf('SDKStartupFailureReason')) {
    assert.ok(Object.hasOwn(STARTUP_FAILURES, code), `${code} is mapped`);
    assert.ok(explainFailure(code), `${code} explains itself`);
  }
});

test('every API error code but unknown has a message', () => {
  for (const code of unionOf('SDKAssistantMessageError')) {
    if (code === 'unknown') assert.equal(explainFailure(code), null);
    else assert.ok(Object.hasOwn(API_ERRORS, code) && explainFailure(code), `${code} is mapped`);
  }
});

test('sign-in problems point to Providers, the terms review to a terminal', () => {
  assert.match(explainFailure('authentication_failed'), /Open Providers… to sign in again/);
  assert.match(explainFailure('org_signin_ended'), /Open Providers… to sign in again/);
  assert.match(explainFailure('consumer_terms_review_in_terminal'), /run claude once in a terminal/);
  assert.equal(explainFailure('no_such_code'), null);
  assert.equal(explainFailure(undefined), null);
});

test('a refused start reads errors[] and the reason, not result', () => {
  const text = resultErrorText({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['Your organization sign-in has ended.'],
    startup_failure_reason: 'org_signin_ended',
  });
  assert.match(text, /Open Providers…/);
  // Where Claude Code's own words carry the fix (a URL), they are kept.
  const web = resultErrorText({ subtype: 'error_during_execution', errors: ['Accept at https://claude.ai/terms'], startup_failure_reason: 'consumer_terms_accept_on_web' });
  assert.match(web, /https:\/\/claude\.ai\/terms/);
});

test('an invalid config file names the file and its backup', () => {
  const text = resultErrorText({
    subtype: 'error_during_execution',
    errors: ['bad json'],
    startup_failure_reason: 'config_file_invalid',
    invalid_config_file: { path: '/h/.claude.json', is_global: true, backup_searched: true, backup_path: '/h/.claude/backups/x.json' },
  });
  assert.match(text, /\/h\/\.claude\.json/);
  assert.match(text, /backups\/x\.json/);
});

test('other error results fall back to errors[], then result, then a default', () => {
  assert.equal(resultErrorText({ subtype: 'success', result: 'hi' }), undefined);
  assert.equal(resultErrorText({ subtype: 'error_during_execution', errors: ['boom', ' ', 'bang'] }), 'boom bang');
  assert.equal(resultErrorText({ subtype: 'error_during_execution', result: 'old shape' }), 'old shape');
  assert.equal(resultErrorText({ subtype: 'error_during_execution', errors: [] }), 'Claude Code stopped with an error.');
  assert.match(resultErrorText({ subtype: 'error_max_turns', errors: [] }), /turn limit/);
  assert.match(resultErrorText({ subtype: 'error_max_budget_usd', errors: ['Reached $5'] }), /spending limit\. Reached \$5/);
});

test('an API retry says which attempt and how long the wait is', () => {
  assert.equal(
    retryNoticeText({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 4200, error_status: 529, error: 'overloaded' }),
    "Claude's API is busy, retrying (attempt 2 of 10) in 4s.",
  );
  assert.match(retryNoticeText({ attempt: 1, max_retries: 3, retry_delay_ms: 100, error_status: null, error: 'unknown' }), /could not be reached.*in 1s/);
  assert.match(retryNoticeText({ attempt: 1, max_retries: 1, retry_delay_ms: 0, error_status: null, error: 'unknown', no_response: { waited_ms: 1, retry_wait_ms: 1 } }), /did not answer in time/);
});
