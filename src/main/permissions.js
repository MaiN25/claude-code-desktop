'use strict';
/**
 * Permission rules and a short list of other settings: read them from every
 * place Claude Code takes them, and change them in two files the person owns.
 *
 * Reading: the user settings.json of a config folder (~/.claude or a
 * provider's own CLAUDE_CONFIG_DIR) and the chat folder's
 * `.claude/settings.local.json` are parsed here, so the sheet shows exactly
 * the text a later write is checked against. The folder's
 * `.claude/settings.json` (project), the managed policy tier and anything
 * else come from the SDK's `resolveSettings` (see ipc/permissions.js) and are
 * shown read only, as are rules a provider loads from ~/.claude and rules a
 * running chat holds for itself (`listPermissionRules`).
 *
 * Writing: the SDK can read rules but has no call that changes them on
 * demand (`updateSettings` takes only outputStyle and effortLevel). So the
 * app edits the files itself, within strict bounds:
 *  - only the user settings.json and the folder's settings.local.json, never
 *    the project file or a managed one;
 *  - only `permissions.allow|ask|deny` (one rule added or removed),
 *    `permissions.defaultMode`, and the keys in SETTING_KEYS (the Claude Code
 *    settings sheet, user file only), each value checked here; every other key
 *    stays, in its order;
 *  - refused when the file changed on disk since the read the sheet showed
 *    (modification time and content hash), or when it does not parse;
 *  - written through a temp file and a rename, with the original's mode, to
 *    the file a link points at rather than over the link;
 *  - the first change of an app run keeps the file as it was in the app's
 *    data folder, `settings-backups/<hash>-<name>.bak` (mode 0600), never
 *    next to the file, where a folder's backup would land in its repo;
 *    `settings-backups/index.json` maps each hash to the file it came from.
 * Running Claude Code processes watch these files and pick a change up on
 * their own.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./platform');
const { UserError } = require('./user-error');
const { readJson, writeJson, writeText } = require('./json-file');

/** The three rule lists, in the order Claude Code applies them: deny wins over ask, ask over allow. */
const LISTS = ['allow', 'ask', 'deny'];

/**
 * The SDK's PermissionMode values (sdk.d.ts `PermissionMode`, checked by
 * test/permissions.test.js), the only ones `defaultMode` may take.
 */
const MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'];

/** Scopes this app writes. Everything else is read only. */
const EDITABLE = ['user', 'local'];

const MAX_RULE = 1000;
const TOOL = /^[A-Za-z][A-Za-z0-9_.-]{0,199}\*?$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** Characters that do not show, or reorder text, escaped wherever a rule is displayed. */
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

class PermissionsError extends UserError {}

const plainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const bad = (message) => {
  throw new PermissionsError(message);
};

/* -------------------------------- checking -------------------------------- */

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,199}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const MAX_ATTRIBUTION = 2000;

const checkBool = (label) => (v) => (typeof v === 'boolean' ? v : bad(`${label} is on or off.`));

function checkModelName(v, label = 'A model') {
  if (typeof v !== 'string' || !MODEL.test(v.trim())) bad(`${label} is a model name or alias, such as opus or claude-sonnet-4-5.`);
  return v.trim();
}

/** A short line of text: trimmed, not empty, no control characters. */
const checkLine = (label, max, pattern) => (v) => {
  if (typeof v !== 'string' || !v.trim()) bad(`Type a ${label}.`);
  const t = v.trim();
  if (t.length > max) bad(`A ${label} is at most ${max} characters.`);
  if (CONTROL.test(t) || (pattern && !pattern.test(t))) bad(`That is not a ${label}.`);
  return t;
};

function checkAttribution(v) {
  if (v === false) return { commit: '', pr: '' };
  if (!plainObject(v)) bad('Attribution is hidden, or a commit and pull request text.');
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === 'commit' || k === 'pr') {
      if (typeof val !== 'string') bad('Attribution text must be text.');
      if (val.length > MAX_ATTRIBUTION) bad(`Attribution text is at most ${MAX_ATTRIBUTION} characters.`);
      if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(val)) bad('Attribution text has no control characters.');
      out[k] = val;
    } else if (k === 'sessionUrl') {
      out[k] = checkBool('The session link')(val);
    } else {
      bad(`Attribution has no "${k}".`);
    }
  }
  return out;
}

/**
 * The settings the Claude Code settings sheet may write, each with its check.
 * Every key is in the SDK's `Settings` type (test/permissions.test.js checks
 * sdk.d.ts). A check returns the value to store or throws; null clears a key.
 */
const SETTING_KEYS = {
  alwaysThinkingEnabled: checkBool('Thinking'),
  showThinkingSummaries: checkBool('Thinking summaries'),
  outputStyle: checkLine('output style name', 100),
  attribution: checkAttribution,
  includeCoAuthoredBy: checkBool('Co-authored-by'),
  autoMemoryEnabled: checkBool('Auto memory'),
  autoCompactEnabled: checkBool('Auto compact'),
  fastMode: checkBool('Fast mode'),
  fallbackModel: (v) => {
    const list = typeof v === 'string' ? v.split(',') : v;
    if (!Array.isArray(list)) bad('Fallback models are a list of model names.');
    const names = list.map((m) => (typeof m === 'string' ? m.trim() : m)).filter((m) => m !== '');
    if (!names.length) bad('Type at least one fallback model, or clear the setting.');
    if (names.length > 10) bad('At most 10 fallback models.');
    return names.map((m) => checkModelName(m, 'A fallback model'));
  },
  cleanupPeriodDays: (v) => {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (!Number.isInteger(n) || n < 1 || n > 36500) bad('Keep chats for a whole number of days, 1 to 36500.');
    return n;
  },
  language: checkLine('language', 50, /^[\p{L}\p{M}][\p{L}\p{M} ()_-]*$/u),
  effortLevel: (v) => (EFFORTS.includes(v) ? v : bad(`Effort is one of ${EFFORTS.join(', ')}.`)),
  model: (v) => checkModelName(v),
};

/** A setting the sheet may write, checked: `{ key, value }`, value null to clear. Throws when it is not allowed. */
function checkSetting(key, value) {
  if (typeof key !== 'string' || !Object.hasOwn(SETTING_KEYS, key)) bad('That setting cannot be changed here.');
  if (value === null || value === undefined) return { key, value: null };
  return { key, value: SETTING_KEYS[key](value) };
}

/** A rule typed by a person, trimmed and checked: `Tool` or `Tool(specifier)`. Throws when it is not one. */
function checkRule(input) {
  if (typeof input !== 'string') bad('Type a rule, for example Bash(npm test:*).');
  const rule = input.trim();
  if (!rule) bad('Type a rule, for example Bash(npm test:*).');
  if (rule.length > MAX_RULE) bad(`A rule is at most ${MAX_RULE} characters.`);
  if (CONTROL.test(rule)) bad('A rule is one line, with no control characters.');
  const open = rule.indexOf('(');
  const tool = open === -1 ? rule : rule.slice(0, open);
  if (!TOOL.test(tool)) {
    bad('A rule starts with a tool name, such as Bash, Read, WebFetch or mcp__server__tool.');
  }
  if (open !== -1) {
    if (!rule.endsWith(')')) bad('A rule with a specifier ends with ")", as in Bash(npm test:*).');
    if (!rule.slice(open + 1, -1).trim()) bad('The part in brackets is empty. Leave the brackets out to match every use of the tool.');
  }
  return rule;
}

function checkList(list) {
  if (!LISTS.includes(list)) bad('Pick Allow, Ask or Deny.');
  return list;
}

/** A default mode, or null to clear it. */
function checkMode(mode) {
  if (mode === null || mode === undefined || mode === '') return null;
  if (!MODES.includes(mode)) bad(`The default mode must be one of ${MODES.join(', ')}.`);
  return mode;
}

function checkScope(scope) {
  if (!EDITABLE.includes(scope)) bad('Only your user settings and this folder\'s local settings can be changed here.');
  return scope;
}

/** A rule as it can be shown: characters that do not show become \u{…}. */
const visible = (text) => String(text).replace(INVISIBLE, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

/* --------------------------------- files ---------------------------------- */

/**
 * The file a scope writes: the config folder's settings.json for `user`, the
 * folder's .claude/settings.local.json for `local`. Built here, never taken
 * from the renderer.
 */
function settingsPath(scope, { configDir, cwd }) {
  if (scope === 'user') {
    if (!configDir || !path.isAbsolute(configDir)) bad('No config folder for user settings.');
    return path.join(configDir, 'settings.json');
  }
  if (scope === 'local') {
    if (!cwd || !path.isAbsolute(cwd)) bad('Open a folder first: local settings belong to a folder.');
    return path.join(cwd, '.claude', 'settings.local.json');
  }
  return bad(`Unknown scope "${scope}".`);
}

const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** What a write is checked against: whether the file was there, when it changed and what it held. */
const stampOf = (exists, text, mtimeMs) => (exists ? { exists: true, mtimeMs, hash: hashOf(text) } : { exists: false });

const sameStamp = (a, b) =>
  Boolean(a && b) && a.exists === b.exists && (!a.exists || (a.hash === b.hash && a.mtimeMs === b.mtimeMs));

/** Settings text parsed: `{}` for an empty file. Throws when it is not a JSON object. */
function parseSettings(text) {
  const body = String(text).replace(/^\ufeff/, '');
  if (!body.trim()) return {};
  let value;
  try {
    value = JSON.parse(body);
  } catch (err) {
    bad(`It is not valid JSON (${err.message}). Fix it in an editor first.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('It does not hold a JSON object. Fix it in an editor first.');
  return value;
}

/**
 * A settings file as read now: `{ path, exists, stamp, settings, error }`.
 * `settings` is null when the file does not parse (`error` says why).
 */
function readSettingsFile(file) {
  let text;
  let stat;
  try {
    stat = fs.statSync(file);
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { path: file, exists: false, stamp: stampOf(false), settings: {}, text: '' };
    return { path: file, exists: true, stamp: null, settings: null, text: '', error: `Could not read it: ${err.message}` };
  }
  const out = { path: file, exists: true, stamp: stampOf(true, text, stat.mtimeMs), text };
  try {
    out.settings = parseSettings(text);
  } catch (err) {
    out.settings = null;
    out.error = err.message;
  }
  return out;
}

/* ------------------------------ the change -------------------------------- */

/**
 * `settings` with one change made to its `permissions`, as a new object.
 * Every other key, and the order of all keys, stays. A key that is created
 * goes last.
 * @param {object} settings
 * @param {{ op: 'add'|'remove'|'mode'|'set', list?: string, rule?: string, mode?: string|null, key?: string, value?: * }} change
 */
function applyChange(settings, change) {
  const next = JSON.parse(JSON.stringify(settings || {}));
  if (change.op === 'set') {
    const { key, value } = checkSetting(change.key, change.value);
    if (value === null) delete next[key];
    else next[key] = value;
    return next;
  }
  if ('permissions' in next && !plainObject(next.permissions)) bad('Its "permissions" is not an object. Fix it in an editor first.');
  const perms = next.permissions || {};
  if (change.op === 'add' || change.op === 'remove') {
    const list = checkList(change.list);
    if (list in perms && !Array.isArray(perms[list])) bad(`Its "permissions.${list}" is not a list. Fix it in an editor first.`);
    const rules = perms[list] || [];
    if (change.op === 'add') {
      const rule = checkRule(change.rule);
      if (rules.includes(rule)) bad(`${rule} is already in the ${list} list there.`);
      perms[list] = [...rules, rule];
    } else {
      if (typeof change.rule !== 'string' || !rules.includes(change.rule)) bad('That rule is no longer in the file. Reload to see what it holds now.');
      perms[list] = rules.filter((r) => r !== change.rule);
    }
  } else if (change.op === 'mode') {
    const mode = checkMode(change.mode);
    if (mode) perms.defaultMode = mode;
    else delete perms.defaultMode;
  } else {
    bad('Unknown change.');
  }
  if (!('permissions' in next) && !Object.keys(perms).length) return next;
  next.permissions = perms;
  return next;
}

/** `settings` as text in the style of `original`: its indent, its final newline, its byte-order mark. */
function formatSettings(settings, original = '') {
  const indent = /\n([ \t]+)"/.exec(original)?.[1] || '  ';
  const bom = original.startsWith('\ufeff') ? '\ufeff' : '';
  const newline = original === '' || original.endsWith('\n') ? '\n' : '';
  return `${bom}${JSON.stringify(settings, null, indent)}${newline}`;
}

/** Files backed up in this app run: one backup each, before the first change. */
const backedUp = new Set();

/**
 * Keep `text`, the contents of `file` before a change, in the app's data
 * folder: `settings-backups/<sha1 of the absolute path, 12 chars>-<name>.bak`,
 * mode 0600, and record the hash in that folder's index.json so a person can
 * tell which file each backup came from. Returns the backup's path.
 */
function backupSettings(file, text, { dir = path.join(dataDir(), 'settings-backups') } = {}) {
  const abs = path.resolve(file);
  const hash = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 12);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bak = path.join(dir, `${hash}-${path.basename(abs)}.bak`);
  fs.writeFileSync(bak, text, { mode: 0o600 });
  fs.chmodSync(bak, 0o600);
  const indexFile = path.join(dir, 'index.json');
  const parsed = readJson(indexFile, {});
  const index = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  if (index[hash] !== abs) writeJson(indexFile, { ...index, [hash]: abs }, { mode: 0o600, indent: 2 });
  return bak;
}

/**
 * Make `change` to `file`, provided it still matches `base` (the stamp of the
 * read the change was based on). Returns the new stamp.
 * @param {string} file  from settingsPath
 * @param {object} change  see applyChange
 * @param {object} base  the stamp the sheet was showing
 */
function writeChange(file, change, base, { backups = backedUp } = {}) {
  const now = readSettingsFile(file);
  const name = path.basename(file);
  if (!base || !sameStamp(base, now.stamp)) {
    bad(`${name} changed on disk since this list was read. Reload to see it, then try again.`);
  }
  if (now.settings === null) bad(`${name}: ${now.error}`);
  const next = applyChange(now.settings, change);
  const text = formatSettings(next, now.text);

  // Write where a link points, so a linked settings file stays linked.
  const target = now.exists ? fs.realpathSync(file) : file;
  const mode = now.exists ? fs.statSync(target).mode & 0o7777 : undefined;
  if (now.exists && !backups.has(target)) {
    backupSettings(file, now.text);
    backups.add(target);
  }
  writeText(target, text, { mode });
  const stat = fs.statSync(target);
  return { stamp: stampOf(true, text, stat.mtimeMs), permissions: next.permissions || {}, settings: next };
}

/* ------------------------------ the listing ------------------------------- */

/** What the sheet calls each place a rule comes from, and why it cannot change one there. */
const SCOPES = {
  user: { label: 'User', editable: true },
  local: { label: 'Folder (local)', editable: true },
  project: { label: 'Project', why: 'In this folder\'s .claude/settings.json, shared with the repo. Edit that file to change it.' },
  managed: { label: 'Managed', why: 'Set by your organization\'s managed settings.' },
  shared: { label: 'From ~/.claude', why: 'This provider loads it from ~/.claude. Pick ~/.claude above to change it.' },
  flag: { label: 'Flag', why: 'Passed to Claude Code when the chat started.' },
  session: { label: 'This session', why: 'Allowed for this chat only. It ends with the chat.' },
  other: { label: 'Claude Code', why: 'Added by Claude Code for this chat.' },
};

/** The SDK's rule sources (listPermissionRules), as the sheet's scopes. */
const LIVE_SOURCE = {
  userSettings: 'user',
  localSettings: 'local',
  projectSettings: 'project',
  policySettings: 'managed',
  flagSettings: 'shared',
  session: 'session',
  cliArg: 'session',
};

/** Rows for one place's `permissions`. */
function rowsOf(permissions, scope, file) {
  if (!plainObject(permissions)) return [];
  const rows = [];
  for (const list of LISTS) {
    const rules = Array.isArray(permissions[list]) ? permissions[list] : [];
    for (const rule of rules) {
      if (typeof rule !== 'string') continue;
      rows.push({ list, rule, display: visible(rule), scope, ...(file ? { path: file } : {}) });
    }
  }
  return rows;
}

const describe = (d) =>
  d && typeof d === 'object'
    ? { prefix: visible(d.prefix || ''), emphasis: visible(d.emphasis || ''), suffix: visible(d.suffix || '') }
    : null;

/**
 * Every rule the sheet lists, with each place's default mode.
 * @param {object} p
 * @param {object} p.user  readSettingsFile of the user file
 * @param {object} [p.local]  readSettingsFile of the local file, when there is a folder
 * @param {Array<{source: string, settings: object, path?: string}>} [p.resolved]  resolveSettings sources
 * @param {object} [p.shared]  the `permissions` a provider loads from ~/.claude
 * @param {{ rules: object[] }} [p.live]  a running chat's listPermissionRules state
 */
function collect({ user, local, resolved = [], shared = null, live = null }) {
  const rows = [];
  const modes = {};
  const files = {};
  for (const [scope, file] of [['user', user], ['local', local]]) {
    if (!file) continue;
    files[scope] = { path: file.path, exists: file.exists, stamp: file.stamp, ...(file.error ? { error: file.error } : {}) };
    if (!file.settings) continue;
    rows.push(...rowsOf(file.settings.permissions, scope, file.path));
    const m = file.settings.permissions?.defaultMode;
    if (typeof m === 'string') modes[scope] = m;
  }
  for (const s of resolved) {
    const scope = s.source === 'project' ? 'project' : s.source === 'managed' ? 'managed' : s.source === 'flag' ? 'flag' : null;
    if (!scope) continue;
    rows.push(...rowsOf(s.settings?.permissions, scope, s.path));
    const m = s.settings?.permissions?.defaultMode;
    if (typeof m === 'string' && !modes[scope]) modes[scope] = m;
  }
  if (shared) {
    rows.push(...rowsOf(shared, 'shared'));
    if (typeof shared.defaultMode === 'string') modes.shared = shared.defaultMode;
  }
  if (live && Array.isArray(live.rules)) {
    const index = new Map(rows.map((r) => [`${r.scope}\u0000${r.list}\u0000${r.rule}`, r]));
    for (const entry of live.rules) {
      if (!entry || !LISTS.includes(entry.behavior) || typeof entry.rule !== 'string') continue;
      const scope = LIVE_SOURCE[entry.source] || 'other';
      const known = index.get(`${scope}\u0000${entry.behavior}\u0000${entry.rule}`);
      const description = describe(entry.description);
      if (known) {
        if (description) known.description = description;
        if (entry.notInEffect) known.notInEffect = true;
      } else if (scope === 'session' || scope === 'other') {
        rows.push({ list: entry.behavior, rule: entry.rule, display: visible(entry.rule), scope, ...(description ? { description } : {}) });
      }
    }
  }
  for (const r of rows) {
    const s = SCOPES[r.scope];
    r.scopeLabel = s.label;
    r.editable = Boolean(s.editable);
    if (!r.editable) r.readOnly = s.why;
  }
  return { rules: rows, modes, files };
}

/* --------------------------- effective settings ---------------------------- */

/** Setting names whose values may be secrets: hidden wherever they appear, at any depth. */
const SECRET_NAME = /token|secret|passw|credential|auth|api[-_]?key|apikey|private|cookie|header|helper|bearer|key$|^env$/i;
/** Values that look like a key or token whatever their name. */
const TOKENISH = /^(sk-|sk_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abposr]-|AKIA|ASIA|AIza|eyJ)[A-Za-z0-9._\-]{8,}/;
const HIDDEN = '(hidden)';

function maskString(text) {
  if (TOKENISH.test(text)) return HIDDEN;
  // A long run of key characters in mixed case with digits, or a long hex string; not a lowercase model id.
  const keyLike = /^[A-Za-z0-9+/=_-]{32,}$/.test(text) && /[A-Z]/.test(text) && /[a-z]/.test(text) && /\d/.test(text);
  if (keyLike || /^[a-f0-9]{40,}$/i.test(text)) return HIDDEN;
  // Credentials in a URL, and a bearer token in a line of text.
  return text.replace(/(\/\/)[^/@\s]+@/g, `$1${HIDDEN}@`).replace(/(bearer\s+)\S+/gi, `$1${HIDDEN}`);
}

/**
 * `value`, the setting `key` holds, with anything that may be a secret
 * replaced by "(hidden)": every value under `env`, any value whose name looks
 * like a token, key, header or helper (apiKeyHelper, headers, ...), and any
 * text that looks like a key. Runs in main, before a value goes to the
 * renderer.
 */
function maskSetting(key, value) {
  const walk = (name, v, depth) => {
    if (name !== null && SECRET_NAME.test(name)) {
      if (plainObject(v)) return Object.fromEntries(Object.keys(v).map((k) => [k, HIDDEN]));
      return v === null || typeof v === 'boolean' ? v : HIDDEN;
    }
    if (typeof v === 'string') return maskString(v);
    if (depth > 20) return HIDDEN;
    if (Array.isArray(v)) return v.map((x) => walk(null, x, depth + 1));
    if (plainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(k, x, depth + 1)]));
    return v;
  };
  return walk(key, value, 0);
}

const MAX_DISPLAY = 400;

/** A setting's value as one line of text for the sheet, masked and with invisible characters shown. */
function displaySetting(key, value) {
  const masked = maskSetting(key, value);
  let text = typeof masked === 'string' ? masked : JSON.stringify(masked);
  if (text === undefined) text = String(masked);
  if (text.length > MAX_DISPLAY) text = `${text.slice(0, MAX_DISPLAY)}…`;
  return visible(text);
}

/** What the sheet calls each source resolveSettings names. */
const SOURCE_LABELS = { user: 'User', project: 'Project', local: 'Folder (local)', managed: 'Managed', flag: 'Flag' };

/**
 * The rows of the Effective settings list, from a resolveSettings result:
 * each top-level key, its value as masked text, and the source and file it
 * came from. Raw values never leave this function.
 */
function effectiveRows(resolved) {
  const effective = plainObject(resolved?.effective) ? resolved.effective : {};
  const provenance = plainObject(resolved?.provenance) ? resolved.provenance : {};
  return Object.keys(effective)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => {
      const from = provenance[key] || {};
      const source = typeof from.source === 'string' ? from.source : null;
      return {
        key: visible(key),
        display: displaySetting(key, effective[key]),
        source,
        sourceLabel: SOURCE_LABELS[source] || source || 'Unknown',
        ...(typeof from.path === 'string' && path.isAbsolute(from.path) ? { path: from.path } : {}),
        editable: Object.hasOwn(SETTING_KEYS, key),
      };
    });
}

/** The values the sheet's form starts from: the allowlisted keys as the user file holds them. */
function editableValues(settings) {
  const out = {};
  if (!plainObject(settings)) return out;
  for (const key of Object.keys(SETTING_KEYS)) if (key in settings) out[key] = maskSetting(key, settings[key]);
  return out;
}

module.exports = {
  MODES,
  SETTING_KEYS,
  checkSetting,
  maskSetting,
  displaySetting,
  effectiveRows,
  editableValues,
  SCOPES,
  PermissionsError,
  checkRule,
  checkMode,
  checkScope,
  visible,
  settingsPath,
  readSettingsFile,
  applyChange,
  formatSettings,
  writeChange,
  collect,
};
