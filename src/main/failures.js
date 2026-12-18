'use strict';
/**
 * Plain-language text for the ways a chat can fail: why Claude Code refused to
 * start (a result's `startup_failure_reason`), why an API call failed (an
 * assistant message's `error`, or an `api_retry`), and how an error result
 * ended. Each known code gets what happened and, where there is one, what to
 * do about it. Pure: no Electron, no I/O.
 */

/** Where the app's own sign-in lives. */
const SIGN_IN = 'Open Providers… to sign in again.';
const ADMIN = 'Ask your organization admin.';
const APP_BUG = 'The app started Claude Code in a way it refused. Please report this.';

/**
 * Why Claude Code refused to start (SDKStartupFailureReason). `detail` marks
 * the codes whose `errors` text says something the summary cannot, such as a
 * URL or which check failed.
 */
const STARTUP_FAILURES = {
  org_pin_api_key_conflict: ['Your organization requires its own sign-in, and this provider uses an API key.', 'Open Providers… and sign in with your organization account.'],
  provider_not_allowed: ['Your organization does not allow this provider on this computer.', 'Open Providers… and pick one it allows.'],
  org_verify_failed: ['Claude Code could not verify your organization sign-in.', `Check your network and send again, or ${SIGN_IN.toLowerCase()}`],
  org_pin_mismatch: ['This sign-in belongs to an organization this computer does not allow.', 'Open Providers… to sign in to the right organization.'],
  managed_settings_invalid: ["Your organization's managed settings could not be used.", ADMIN, true],
  remote_settings_required_unavailable: ['Settings your organization requires could not be loaded.', 'Check your network and send again.'],
  gateway_signin_required: ['The cloud gateway ended this sign-in.', SIGN_IN],
  gateway_access_denied: ['The cloud gateway refused this account.', ADMIN],
  proxy_invalid: ['A proxy setting is not a complete URL.', "Fix HTTPS_PROXY or HTTP_PROXY in this provider's settings or your environment."],
  temp_dir_unusable: ["Claude Code's temporary folder is unsafe or could not be created.", 'Check the permissions of your temporary folder.'],
  cwd_unavailable: ["This chat's folder was moved, deleted or cannot be read.", 'Open the folder again with Open Folder…, or start the chat in another folder.'],
  shell_tool_missing: ['Claude Code found no shell to run commands with.', 'Install Git for Windows (it includes Git Bash), then send again.'],
  session_held_by_background: ['This chat is running as a background session.', 'Wait for it to finish, or stop it, then send again.'],
  worktree_resume_refused: ["This chat's worktree failed Claude Code's safety checks.", null, true],
  worktree_unverified: ["This chat's worktree could not be checked right now.", 'Send the message again.'],
  cli_version_too_old: ['This Claude Code version is older than Anthropic now allows.', 'Update the app so it brings a newer Claude Code.'],
  bypass_root: ['Bypass permissions mode cannot run as the root user.', 'Pick another permission mode.'],
  org_config_required_unavailable: ['Settings your organization requires could not be loaded.', 'Check your network and send again.'],
  org_config_refused: ['Your organization refused its settings for this sign-in.', `${SIGN_IN} If that does not help, ask your organization admin.`],
  sandbox_required_unavailable: ['Your organization requires a sandbox, and it cannot run here.', ADMIN, true],
  initialize_not_first: [APP_BUG, null, true],
  managed_settings_not_delivered: [APP_BUG, null, true],
  initialize_fields_not_delivered: [APP_BUG, null, true],
  config_file_invalid: ['A Claude Code settings file is not valid JSON.', null, true],
  sideload_flags_disabled: ['Your organization blocks plugins, agents and connectors added by the app.', 'Turn them off for this chat, or ask your organization admin.'],
  resume_target_not_found: ["Claude Code could not find this chat's conversation to resume.", 'Start a new chat.'],
  consumer_terms_review_in_terminal: ["Anthropic's Consumer Terms have changed and need your answer.", 'Accept the updated terms: run claude once in a terminal, then send again.'],
  consumer_terms_accept_on_web: ["Anthropic's Consumer Terms have changed and need your answer.", 'Accept them on claude.ai, then send again.', true],
  org_signin_ended: ['Your organization sign-in has ended.', SIGN_IN],
};

/** Why an API call failed (SDKAssistantMessageError). `unknown` has nothing to add. */
const API_ERRORS = {
  authentication_failed: ['Claude Code could not sign in to Claude.', SIGN_IN],
  oauth_org_not_allowed: ["This sign-in's organization does not allow Claude Code.", 'Open Providers… to sign in with another account.'],
  account_on_hold: ['This account is on hold.', "Check the account's status with its owner or admin."],
  verification_required: ['This account needs to be verified first.', 'Verify it, then send again.'],
  billing_error: ["There is a billing problem with this provider's account.", 'Check its plan or credit balance, then send again.'],
  rate_limit: ['You have reached a usage limit.', 'Wait for it to reset (the status bar shows when), or switch provider in Providers….'],
  overloaded: ["Claude's API is overloaded right now.", 'Send the message again in a minute.'],
  invalid_request: ["Claude's API refused the request.", null],
  model_not_found: ['This provider does not offer the chosen model.', 'Pick another model.'],
  server_error: ["Claude's API had a server error.", 'Send the message again.'],
  max_output_tokens: ['The reply reached its length limit and was cut short.', 'Ask Claude to continue.'],
  cloud_credential_error: ["The cloud provider's credentials did not work.", 'Refresh them (for example aws sso login or gcloud auth login), then send again.'],
};

/** How an error result ended, for the subtypes that are not a failure as such. */
const RESULT_SUBTYPES = {
  error_max_turns: 'Stopped: this reply reached its turn limit.',
  error_max_budget_usd: 'Stopped: this chat reached its spending limit.',
  error_max_structured_output_retries: 'Stopped: Claude could not produce output in the required shape.',
};

const joined = (parts) => parts.filter(Boolean).join(' ');

/**
 * What happened and what to do, for a startup failure reason or an API error
 * code; null for a code with nothing useful to say. `detail` is Claude Code's
 * own message, added where the summary alone would hide something.
 */
function explainFailure(code, detail = '') {
  if (Object.hasOwn(STARTUP_FAILURES, code)) {
    const [what, fix, withDetail] = STARTUP_FAILURES[code];
    return joined([what, withDetail && detail ? detail : null, fix]);
  }
  if (Object.hasOwn(API_ERRORS, code)) return joined(API_ERRORS[code]);
  return null;
}

/** Claude Code's own messages on an error result, as one line of text. */
function errorsOf(message) {
  const list = Array.isArray(message?.errors) ? message.errors : [];
  return list.map((e) => String(e ?? '').trim()).filter(Boolean).join(' ');
}

/**
 * The notice for a result that did not succeed, or undefined when there is
 * nothing to show. Error results carry `errors[]` and, for a refused start,
 * `startup_failure_reason`; older results carried `result`.
 */
function resultErrorText(message) {
  if (!message || message.subtype === 'success') return undefined;
  const detail = errorsOf(message);
  let text = explainFailure(message.startup_failure_reason, detail);
  if (text && message.startup_failure_reason === 'config_file_invalid') {
    const file = message.invalid_config_file;
    if (file?.path) {
      const backup = file.backup_path ? ` or restore it from ${file.backup_path}` : '';
      text = joined([text, `Fix ${file.path}${backup}, then send again.`]);
    }
  }
  if (text) return text;
  const said = detail || (typeof message.result === 'string' ? message.result.trim() : '');
  const why = RESULT_SUBTYPES[message.subtype];
  if (why) return joined([why, said && said !== why ? said : null]);
  return said || 'Claude Code stopped with an error.';
}

/**
 * The notice for an API call Claude Code will retry: one line that the
 * renderer updates in place for each attempt.
 */
function retryNoticeText(message) {
  const attempt = Number(message?.attempt) || 1;
  const max = Number(message?.max_retries) || attempt;
  const wait = Math.max(1, Math.round((Number(message?.retry_delay_ms) || 0) / 1000));
  let what = "Claude's API is busy";
  if (message?.no_response) what = "Claude's API did not answer in time";
  else if (message?.error_status === null) what = "Claude's API could not be reached";
  else if (message?.error === 'server_error') what = "Claude's API had a server error";
  else if (message?.error === 'authentication_failed') what = 'Claude Code could not sign in to Claude';
  return `${what}, retrying (attempt ${attempt} of ${max}) in ${wait}s.`;
}

module.exports = { explainFailure, resultErrorText, retryNoticeText, STARTUP_FAILURES, API_ERRORS };
