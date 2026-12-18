'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { UserError } = require('../src/main/user-error');
const { withTimeout } = require('../src/main/timeout');
const { ProfileError } = require('../src/main/profiles-store');

test('UserError carries a remedy and subclasses keep their name', () => {
  const err = new ProfileError('x', { remedy: 'do y' });
  assert.ok(err instanceof UserError);
  assert.equal(err.name, 'ProfileError');
  assert.equal(err.remedy, 'do y');
});

test('withTimeout resolves in time and rejects with its message when late', async () => {
  assert.equal(await withTimeout(Promise.resolve(1), 1000, 'late'), 1);
  await assert.rejects(withTimeout(new Promise(() => {}), 10, 'late'), /late/);
});
