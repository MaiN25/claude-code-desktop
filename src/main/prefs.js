'use strict';
/**
 * The app's prefs: window size, sidebar layout, groups, pins, archive, forks,
 * per-chat model and connectors, cost settings. One JSON file in the data
 * folder, held in memory after the first read since this process is its only
 * writer.
 *
 * It holds things a person arranged by hand, so a file that will not parse
 * is moved aside rather than overwritten by the next save of an empty object.
 */

const path = require('node:path');
const { readJson, writeJson } = require('./json-file');
const { dataDir } = require('./platform');

const PREFS_FILE = () => path.join(dataDir(), 'prefs.json');

let cache = null;

/** Every pref, read once. */
function loadPrefs() {
  if (cache) return cache;
  const parsed = readJson(PREFS_FILE(), {}, { moveAsideIfBroken: true });
  cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  return cache;
}

/** Merge a patch and write the prefs whole. Returns all of them. */
function savePrefs(patch) {
  const next = { ...loadPrefs(), ...patch };
  cache = next;
  try {
    writeJson(PREFS_FILE(), next, { indent: 2 });
  } catch (err) {
    console.error('[prefs] save failed:', err.message);
  }
  return next;
}

/**
 * Cost settings, with their defaults. compactAt null keeps Claude Code's own
 * window, which a settings.json may have raised to 1M tokens.
 */
function costPrefs(prefs) {
  return {
    compactAt: 'compactAt' in prefs ? prefs.compactAt : 200_000,
    subagentModel: prefs.subagentModel || 'auto',
    advancedTools: Boolean(prefs.advancedTools),
    autoReview: prefs.autoReview || 'turn',
    // 'on' | 'push' (also after a push) | 'off'; older prefs stored true/false.
    topicCheck: prefs.topicCheck === false ? 'off' : ['on', 'push', 'off'].includes(prefs.topicCheck) ? prefs.topicCheck : 'on',
    coldCompact: prefs.coldCompact !== false,
    // The last mode chosen; Bypass is never restored at launch.
    permissionMode: ['default', 'acceptEdits', 'auto', 'plan'].includes(prefs.permissionMode) ? prefs.permissionMode : 'default',
    subagentsWait: prefs.subagentsWait !== false,
    subagentUse: ['needed', 'free', 'off'].includes(prefs.subagentUse) ? prefs.subagentUse : 'needed',
    // How long a chat you left idle keeps its CLI running: minutes, 'quit' or 'off'.
    keepIdle: ['15', '60', 'quit', 'off'].includes(prefs.keepIdle) ? prefs.keepIdle : '15',
  };
}

module.exports = { loadPrefs, savePrefs, costPrefs };
