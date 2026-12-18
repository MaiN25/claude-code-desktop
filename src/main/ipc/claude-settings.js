'use strict';
/**
 * IPC for the Claude Code settings sheet's pick lists: the models and output
 * styles to offer in its selects, for a provider (or `~`) without a running
 * chat. The values themselves are read and written in ipc/permissions.js.
 *
 * Models: the standard aliases plus the model ids the provider names for its
 * tiers (they are in the provider's own record, so no chat is needed).
 * Output styles: the ones Claude Code ships, plus the names of the `.md`
 * files in the target's `output-styles/` folder. Names only: the files'
 * contents never leave main.
 */

const fs = require('node:fs');
const path = require('node:path');
const { handle } = require('./common');
const { targetOf } = require('./permissions');

/** Output styles Claude Code ships with, as it names them in the `outputStyle` setting. */
const BUILT_IN_STYLES = ['default', 'Explanatory', 'Learning'];

/** The standard model aliases the CLI accepts, [value, label]. */
const MODEL_ALIASES = [
  ['opus', 'Opus'],
  ['sonnet', 'Sonnet'],
  ['haiku', 'Haiku'],
  ['opusplan', 'Opus plans, Sonnet writes'],
  ['sonnet[1m]', 'Sonnet, 1M context'],
  ['opus[1m]', 'Opus, 1M context'],
];

const MAX_STYLES = 200;
const NAME_OK = /^[^\x00-\x1f\x7f]{1,100}$/;

/** The models to offer: aliases, then the provider's own tier ids and default model. */
function modelChoices(provider) {
  const out = MODEL_ALIASES.map(([value, label]) => ({ value, label, group: 'Aliases' }));
  const fields = provider?.fields || {};
  const seen = new Set(out.map((m) => m.value));
  for (const [key, label] of [['model', 'Default'], ['opusModel', 'Opus'], ['sonnetModel', 'Sonnet'], ['haikuModel', 'Haiku']]) {
    const id = typeof fields[key] === 'string' ? fields[key].trim() : '';
    if (!id || seen.has(id) || !NAME_OK.test(id)) continue;
    seen.add(id);
    out.push({ value: id, label: `${label}: ${id}`, group: provider.label || 'Provider' });
  }
  return out;
}

/** The `name:` in a style file's front matter, or null. */
function frontMatterName(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const line = m && /^name:\s*(.+)$/m.exec(m[1]);
  return line ? line[1].trim().replace(/^(['"])(.*)\1$/, '$2') : null;
}

/** Names of the user's own styles in `<configDir>/output-styles/*.md`, sorted. A missing folder is none. */
function userStyles(configDir) {
  const dir = path.join(configDir, 'output-styles');
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = new Set();
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
    let name = e.name.slice(0, -3);
    try {
      const fd = fs.openSync(path.join(dir, e.name), 'r');
      try {
        const buf = Buffer.alloc(2048);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        name = frontMatterName(buf.toString('utf8', 0, n)) || name;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Unreadable: the file name still names it.
    }
    if (NAME_OK.test(name) && !BUILT_IN_STYLES.includes(name)) names.add(name);
    if (names.size >= MAX_STYLES) break;
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function register() {
  handle('claude-settings:choices', (payload) => {
    const target = targetOf(payload.profileId);
    return {
      ok: true,
      models: modelChoices(target.provider),
      styles: { builtIn: BUILT_IN_STYLES, user: userStyles(target.configDir) },
    };
  });
}

module.exports = { register, modelChoices, userStyles, frontMatterName, BUILT_IN_STYLES };
