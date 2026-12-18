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
const { cachedJson } = require('./json-file');
const { dataDir } = require('./platform');
const Shortcuts = require('../renderer/shortcuts');

const PREFS_FILE = () => path.join(dataDir(), 'prefs.json');

const store = cachedJson(PREFS_FILE, () => ({}), {
  valid: (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
  moveAsideIfBroken: true,
  indent: 2,
  onWriteError: (err) => console.error('[prefs] save failed:', err.message),
});

/** Every pref, read once. */
const loadPrefs = () => store.get();

/** Merge a patch and write the prefs whole. Returns all of them. */
const savePrefs = (patch) => store.update((all) => ({ ...all, ...patch }));

const isString = (v) => typeof v === 'string';
const isStringOrNull = (v) => v === null || isString(v);
const isBoolean = (v) => typeof v === 'boolean';
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isNumberOrNull = (v) => v === null || isNumber(v);
const isList = Array.isArray;
const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const oneOf = (...values) => (v) => values.includes(v);

/** Subagent tiers; 'inherit' leaves subagents on the chat's model. */
const SUBAGENT_TIERS = ['haiku', 'sonnet', 'opus'];
/** Modes restored at launch: Bypass never is. */
const RESTORED_MODES = ['default', 'acceptEdits', 'auto', 'plan'];

/**
 * Every pref the renderer starts with or writes, in one table.
 *   default    what a missing or invalid value reads as (a function makes a fresh one)
 *   check      the shape a value must have, to be read and to be written
 *   cost       also sent to chat processes (costPrefs)
 *   bootstrap  false: written by the renderer but not sent at start-up
 *   readOnly   true: set by hand in prefs.json, never written by the renderer
 *   legacy     maps an older stored value onto the current ones before checking
 *   restore    a narrower check applied on read only
 * The renderer holds no defaults of its own; it shows what bootstrap sends.
 */
const PREF_SCHEMA = {
  // null leaves the model and effort to Claude Code's own settings.json.
  model: { default: null, check: isStringOrNull, legacy: (v) => v || null },
  effort: { default: null, check: isStringOrNull },
  // Name chats automatically after their first reply (chat-names.js); on unless turned off.
  autoTitles: { default: true, check: isBoolean },
  // null keeps Claude Code's own window, which a settings.json may have raised to 1M tokens.
  compactAt: { default: 200_000, check: isNumberOrNull, cost: true },
  // 'auto' (the old per-task router) and unknown values read as 'inherit'.
  subagentModel: { default: 'inherit', check: oneOf('inherit', ...SUBAGENT_TIERS), cost: true },
  advancedTools: { default: false, check: isBoolean, cost: true, readOnly: true, legacy: Boolean },
  autoReview: { default: 'turn', check: oneOf('turn', 'off'), cost: true },
  // 'on' | 'push' (also after a push) | 'off'; older prefs stored true/false.
  topicCheck: { default: 'on', check: oneOf('on', 'push', 'off'), cost: true, legacy: (v) => (v === false ? 'off' : v === true ? 'on' : v) },
  coldCompact: { default: true, check: isBoolean, cost: true },
  // The last mode chosen; Bypass is never restored at launch.
  permissionMode: { default: 'default', check: isString, restore: oneOf(...RESTORED_MODES), cost: true },
  subagentsWait: { default: true, check: isBoolean, cost: true },
  subagentUse: { default: 'needed', check: oneOf('needed', 'free', 'off'), cost: true },
  // How long a chat you left idle keeps its CLI running: minutes, 'quit' or 'off'.
  keepIdle: { default: '15', check: oneOf('15', '60', 'quit', 'off'), cost: true },
  chatModels: { default: () => ({}), check: isMap },
  chatTools: { default: () => ({}), check: isMap },
  lastProfile: { default: null, check: isString },
  lastCwd: { default: null, check: isString, bootstrap: false },
  sidebarHidden: { default: false, check: isBoolean },
  panelHidden: { default: false, check: isBoolean },
  sidebarMode: { default: 'recent', check: isString },
  collapsedProjects: { default: () => [], check: isList },
  collapsedParents: { default: () => [], check: isList },
  groups: { default: () => [], check: isList },
  showArchived: { default: false, check: isBoolean },
  openRows: { default: () => [], check: isList },
  archived: { default: () => [], check: isList },
  pinned: { default: () => [], check: isList },
  forks: { default: () => ({}), check: isMap },
  shortcuts: { default: () => ({}), check: isMap, legacy: (v) => Shortcuts.sanitizeOverrides(v) },
  mcpOff: { default: () => ({}), check: isMap },
  spend: { default: () => ({}), check: isMap },
  desktopArchiveSeen: { default: () => [], check: isList },
  desktopGroupsSeen: { default: () => [], check: isList },
  archiveDecisions: { default: () => ({}), check: isMap },
  // null before a pane was ever resized.
  sidebarWidth: { default: null, check: isNumberOrNull, legacy: (v) => v || null },
  panelWidth: { default: null, check: isNumberOrNull, legacy: (v) => v || null },
  theme: { default: 'system', check: isString },
  keepAwake: { default: false, check: isBoolean, legacy: Boolean },
};

const defaultOf = (entry) => (typeof entry.default === 'function' ? entry.default() : entry.default);

/** One pref as the renderer and chat processes see it: the saved value if valid, else the default. */
function readPref(key, prefs) {
  const entry = PREF_SCHEMA[key];
  if (!(key in prefs)) return defaultOf(entry);
  const raw = entry.legacy ? entry.legacy(prefs[key]) : prefs[key];
  const ok = entry.check(raw) && (!entry.restore || entry.restore(raw));
  return ok ? raw : defaultOf(entry);
}

const readAll = (prefs, keep) => {
  const out = {};
  for (const [key, entry] of Object.entries(PREF_SCHEMA)) if (keep(entry)) out[key] = readPref(key, prefs);
  return out;
};

/** The settings a chat process needs, with their defaults. */
const costPrefs = (prefs) => readAll(prefs, (e) => e.cost);

/**
 * The prefs the renderer starts with, each with its default. Anything that
 * needs more than the prefs themselves (profiles, a folder that must still
 * exist) is added by the caller.
 * @param {object} prefs  as loadPrefs returns them
 */
const rendererPrefs = (prefs) => readAll(prefs, (e) => e.bootstrap !== false);

/** The prefs the renderer may write, each with the shape it must have. */
const RENDERER_PREFS = Object.fromEntries(
  Object.entries(PREF_SCHEMA)
    .filter(([, e]) => !e.readOnly)
    .map(([key, e]) => [key, e.check]),
);

/**
 * Why the renderer may not write `patch`, or null when it may: every key must
 * be one it writes, with a value of the right type.
 * @param {object} patch
 * @returns {string|null}
 */
function rendererPatchProblem(patch) {
  for (const [key, value] of Object.entries(patch)) {
    const check = Object.hasOwn(RENDERER_PREFS, key) ? RENDERER_PREFS[key] : null;
    if (!check) return `"${key}" is not a setting the app can change.`;
    if (!check(value)) return `"${key}" has the wrong type of value.`;
  }
  return null;
}

module.exports = { loadPrefs, savePrefs, costPrefs, rendererPrefs, rendererPatchProblem, readPref, PREF_SCHEMA };
