'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sessions = require('../src/main/sessions');

test('migrating the old archive list drops malformed keys without touching the SDK', async () => {
  const kept = await sessions.migrateArchived(['nocolon', ':x', '']);
  assert.deepEqual(kept, []);
});

test('migrating an unknown provider keeps the entry for a later try', async () => {
  const kept = await sessions.migrateArchived(['no-such-profile:abc']);
  assert.deepEqual(kept, ['no-such-profile:abc']);
});
