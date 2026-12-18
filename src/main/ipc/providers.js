'use strict';
/**
 * IPC for the Providers screen: list, save, delete, import from an env file,
 * and sign in. Nothing sent back carries a secret (see profiles-store.js).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dialog } = require('electron');
const profiles = require('../profiles-store');
const { profileHealth, syncProvider, syncableProviders } = require('../profiles');
const setupSync = require('../setup-sync');
const platform = require('../platform');
const { claudeBinary } = require('../cli-binary');
const { handle } = require('./common');

/** Each provider with, for a snapshot one, which parts of ~/.claude changed since its last sync (labels only). */
function withChanges(provider) {
  if (profiles.isDefaultDir(provider.configDir)) return provider;
  let changed = [];
  try {
    changed = setupSync.changedSinceSync(provider.configDir, provider.sync, { defaultDir: path.join(os.homedir(), '.claude'), home: os.homedir() });
  } catch {
    // A hint only: leave it out.
  }
  return { ...provider, sync: { ...provider.sync, changed } };
}

const providersPayload = () => ({
  ok: true,
  providers: profiles.describeProviders().map(withChanges),
  health: profileHealth(),
  types: profiles.TYPES,
  syncParts: setupSync.PARTS,
  unlinkedDirs: profiles.discoverConfigDirs(),
});

/**
 * Sync one provider, as one result line. Never throws: a failure becomes
 * `{ id, ok: false, message }`, so one provider cannot stop the others.
 */
function syncOne(id) {
  try {
    const r = syncProvider(id);
    return { id, ok: r.ok, message: setupSync.describeResult(r.label, r), warnings: r.warnings, skipped: r.skipped };
  } catch (err) {
    const label = profiles.getProvider(id)?.label || id;
    return { id, ok: false, message: `${label}: could not sync (${err?.message || err}).`, warnings: [], skipped: [] };
  }
}

function register({ send, window }) {
  handle('providers:list', providersPayload);

  // A new provider with a folder of its own gets your setup right away.
  handle('providers:save', (input) => {
    const isNew = !profiles.getProvider(input.id);
    const id = profiles.saveProvider(input);
    // The provider is saved by now: a failed sync is reported, never thrown.
    const synced = isNew && syncableProviders().some((p) => p.id === id) ? syncOne(id) : null;
    send('sessions:changed');
    return { ...providersPayload(), id, synced };
  });

  /** Copy your setup from ~/.claude into one provider's folder (`id`), or into every one that has its own. */
  handle('providers:sync', ({ id }) => {
    const ids = typeof id === 'string' && id ? [id] : syncableProviders().map((p) => p.id);
    if (!ids.length) return { ok: false, error: 'No provider has a folder of its own, so there is nothing to sync.' };
    const results = ids.map(syncOne);
    return { ...providersPayload(), results };
  });

  handle('providers:delete', ({ id }) => {
    profiles.deleteProvider(id);
    send('sessions:changed');
    return providersPayload();
  });

  /** Read field suggestions from an existing KEY=VALUE env file you pick. */
  handle('providers:import-env', async () => {
    const result = await dialog.showOpenDialog(window(), {
      title: 'Import provider settings from an env file',
      properties: ['openFile', 'showHiddenFiles'],
      defaultPath: os.homedir(),
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, ...profiles.parseEnvFile(fs.readFileSync(result.filePaths[0], 'utf8')) };
  });

  /** Open a terminal on `claude auth login` for a subscription provider's config folder. */
  handle('providers:sign-in', ({ id }) => {
    const provider = profiles.getProvider(id);
    if (!provider) return { ok: false, error: `Unknown provider "${id}".` };
    const dir = profiles.configDirOf(provider);
    const exe = platform.signInExe({ bundled: claudeBinary });
    const command = platform.openSignInTerminal({ configDir: dir, isDefault: platform.samePath(dir, profiles.DEFAULT_CONFIG_DIR), exe });
    return { ok: true, command };
  });
}

module.exports = { register };
