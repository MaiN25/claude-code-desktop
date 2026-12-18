'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Providers are read from CCD_DATA_DIR, never from your real app data.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-providers-'));
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));
process.env.CCD_DATA_DIR = data;
const shared = path.join(data, 'shared-config');
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([
  { id: 'ai', type: 'claude-ai', configDir: shared },
  { id: 'gw', type: 'gateway', configDir: shared },
  { id: 'own', type: 'api-key', configDir: path.join(data, 'own-config') },
]));

const profiles = require('../src/main/profiles-store');

test('providers come from the data folder', () => {
  assert.deepEqual(profiles.listProfiles().map((p) => p.id), ['ai', 'gw', 'own']);
});

test('providers sharing a config folder count once, unknown ones not at all', () => {
  assert.deepEqual(profiles.uniqueByConfigDir(['gw', 'ai', 'missing', 'own']), ['gw', 'own']);
});
