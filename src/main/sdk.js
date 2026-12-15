'use strict';
/**
 * The Agent SDK, loaded once, and the one-at-a-time queue its callers share.
 *
 * The SDK is ESM only, so CommonJS reaches it through a dynamic import(),
 * cached so every module gets the same instance. Two callers must not run
 * SDK work side by side: history calls swap CLAUDE_CONFIG_DIR in the process
 * environment, and helper sub-agents must never fan out into many processes.
 * `serial()` gives each of them its own ordered queue.
 */

let sdkPromise = null;

/** The ESM Agent SDK, imported on first use. */
const loadSdk = () => (sdkPromise ||= import('@anthropic-ai/claude-agent-sdk'));

/**
 * A queue that runs the functions given to it one at a time, in order. One
 * that fails does not stop the ones after it; its caller still gets the error.
 * @returns {<T>(fn: () => Promise<T> | T) => Promise<T>}
 */
function serial() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

module.exports = { loadSdk, serial };
