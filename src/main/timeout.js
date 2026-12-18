'use strict';
/**
 * `promise`, or a rejection with `message` once `ms` pass first. The timer is
 * cleared when either settles, so it never holds the process open.
 */
function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { withTimeout };
