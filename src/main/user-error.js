'use strict';
/**
 * An error whose message is written for the person. `remedy`, when given, says
 * what to do about it. The IPC layer shows these as they are (see `fail` in
 * ipc/common.js); ConfigError, PermissionsError and ProfileError extend it.
 */
class UserError extends Error {
  constructor(message, { remedy } = {}) {
    super(message);
    this.name = new.target.name;
    if (remedy) this.remedy = remedy;
  }
}

module.exports = { UserError };
