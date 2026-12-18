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

/**
 * Cost settings, with their defaults. compactAt null keeps Claude Code's own
 * window, which a settings.json may have raised to 1M tokens.
 */
function costPrefs(prefs) {
  return {
    compactAt: 'compactAt' in prefs ? prefs.compactAt : 200_000,
    // 'inherit' | 'haiku' | 'sonnet' | 'opus'; 'auto' (the old per-task router) and unknown values read as 'inherit'.
    subagentModel: ['haiku', 'sonnet', 'opus'].includes(prefs.subagentModel) ? prefs.subagentModel : 'inherit',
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

const objectOr = (value, fallback) => (value && typeof value === 'object' ? value : fallback);

/**
 * The prefs the renderer starts with, each with its default. Anything that
 * needs more than the prefs themselves (profiles, a folder that must still
 * exist) is added by the caller.
 * @param {object} prefs  as loadPrefs returns them
 */
function rendererPrefs(prefs) {
  return {
    model: prefs.model || null,
    // Medium unless chosen otherwise: most chat turns do not need deep thinking.
    effort: 'effort' in prefs ? prefs.effort : 'medium',
    ...costPrefs(prefs),
    // Name chats automatically after their first reply (chat-names.js); on unless turned off.
    autoTitles: prefs.autoTitles !== false,
    chatModels: objectOr(prefs.chatModels, {}),
    chatTools: objectOr(prefs.chatTools, {}),
    lastProfile: prefs.lastProfile || null,
    sidebarHidden: Boolean(prefs.sidebarHidden),
    panelHidden: Boolean(prefs.panelHidden),
    sidebarMode: prefs.sidebarMode || 'recent',
    collapsedProjects: prefs.collapsedProjects || [],
    collapsedParents: prefs.collapsedParents || [],
    groups: Array.isArray(prefs.groups) ? prefs.groups : [],
    showArchived: Boolean(prefs.showArchived),
    openRows: prefs.openRows || [],
    archived: prefs.archived || [],
    pinned: prefs.pinned || [],
    forks: objectOr(prefs.forks, {}),
    shortcuts: Shortcuts.sanitizeOverrides(prefs.shortcuts),
    mcpOff: objectOr(prefs.mcpOff, {}),
    spend: objectOr(prefs.spend, {}),
    desktopArchiveSeen: prefs.desktopArchiveSeen || [],
    desktopGroupsSeen: prefs.desktopGroupsSeen || [],
    archiveDecisions: prefs.archiveDecisions || {},
    sidebarWidth: prefs.sidebarWidth || null,
    panelWidth: prefs.panelWidth || null,
    theme: prefs.theme || 'system',
    keepAwake: Boolean(prefs.keepAwake),
  };
}

const isString = (v) => typeof v === 'string';
const isStringOrNull = (v) => v === null || isString(v);
const isBoolean = (v) => typeof v === 'boolean';
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isNumberOrNull = (v) => v === null || isNumber(v);
const isList = Array.isArray;
const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The prefs the renderer may write, each with the shape it must have. */
const RENDERER_PREFS = {
  model: isStringOrNull,
  effort: isStringOrNull,
  compactAt: isNumberOrNull,
  subagentModel: isString,
  autoReview: isString,
  topicCheck: isString,
  coldCompact: isBoolean,
  permissionMode: isString,
  subagentsWait: isBoolean,
  subagentUse: isString,
  keepIdle: isString,
  autoTitles: isBoolean,
  chatModels: isMap,
  chatTools: isMap,
  lastProfile: isString,
  lastCwd: isString,
  sidebarHidden: isBoolean,
  panelHidden: isBoolean,
  sidebarMode: isString,
  collapsedProjects: isList,
  collapsedParents: isList,
  groups: isList,
  showArchived: isBoolean,
  openRows: isList,
  archived: isList,
  pinned: isList,
  forks: isMap,
  shortcuts: isMap,
  mcpOff: isMap,
  spend: isMap,
  desktopArchiveSeen: isList,
  desktopGroupsSeen: isList,
  archiveDecisions: isMap,
  // null before a pane was ever resized.
  sidebarWidth: isNumberOrNull,
  panelWidth: isNumberOrNull,
  theme: isString,
  keepAwake: isBoolean,
};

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

module.exports = { loadPrefs, savePrefs, costPrefs, rendererPrefs, rendererPatchProblem };
