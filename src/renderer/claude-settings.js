'use strict';
/*
 * The Claude Code settings sheet: change a short list of Claude Code settings
 * (thinking, model, output style, memory, compaction, attribution, ...) in a
 * provider's user settings.json without a text editor, and see every
 * effective setting with the file it comes from.
 *
 * Main checks every key and value (permissions.SETTING_KEYS) and refuses
 * when the file changed since the sheet read it. Values in the Effective
 * settings list arrive already masked: env values, keys, tokens and helpers
 * never reach this window.
 */

let claudeSettingsView = null;

const CS_CUSTOM = '__custom__';
const CS_BOOL = [['', 'Not set'], ['true', 'On'], ['false', 'Off']];

/** The editable settings, in the order the sheet shows them: [key, label, hint, kind, extra]. */
const CS_FIELDS = [
  ['Thinking', [
    ['alwaysThinkingEnabled', 'Thinking', 'Off turns extended thinking off. Not set or on: thinking is used where the model supports it.', 'bool'],
    ['showThinkingSummaries', 'Thinking summaries', 'Show summaries of Claude\'s thinking in the conversation.', 'bool'],
    ['effortLevel', 'Effort', 'How hard Claude thinks by default. Lower effort uses fewer tokens.', 'select', [['', 'Not set'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high']]],
  ]],
  ['Model', [
    ['model', 'Model', 'The model Claude Code starts with, such as opus, sonnet or a full model ID.', 'choice', { choices: 'models', placeholder: 'Model name or alias' }],
    ['fallbackModel', 'Fallback models', 'Tried in order when the main model is overloaded. Separate names with commas.', 'list', { placeholder: 'sonnet, haiku' }],
    ['fastMode', 'Fast mode', 'Faster output on models that offer it.', 'bool'],
  ]],
  ['Replies', [
    ['outputStyle', 'Output style', 'How Claude writes its replies: a built-in style or one of yours.', 'choice', { choices: 'styles', placeholder: 'Style name' }],
    ['language', 'Language', 'The language Claude replies in, such as japanese or spanish.', 'text', { placeholder: 'Language' }],
  ]],
  ['Memory and history', [
    ['autoMemoryEnabled', 'Auto memory', 'Let Claude read and write its own memory notes.', 'bool'],
    ['autoCompactEnabled', 'Auto compact', 'Compact a conversation automatically when its context fills.', 'bool'],
    ['cleanupPeriodDays', 'Keep chats for (days)', 'Transcripts older than this are deleted from this computer. Default 30.', 'number', { placeholder: '30' }],
  ]],
  ['Commits and pull requests', [
    ['attribution', 'Attribution', 'The Claude Code credit added to commits and pull requests.', 'attribution'],
    ['includeCoAuthoredBy', 'Co-authored-by line (older setting)', 'Replaced by Attribution; kept for older Claude Code versions.', 'bool'],
  ]],
];

/** Open the sheet, on `targetId` or the open chat's provider. */
async function openClaudeSettings(targetId) {
  const data = await bridge.configTargets();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  claudeSettingsView?.remove();
  const { backdrop, sheet, sub } = openSheet({ title: 'Claude Code settings', className: 'manage-sheet cs-sheet', onClose: () => (claudeSettingsView = null) });
  claudeSettingsView = backdrop;
  const cwd = state.cwd || '';
  const targets = data.targets;
  let target = initialPermTarget(targets, targetId);
  let current = null;
  let choices = null;

  sub.textContent = 'Changes go to the provider\'s user settings.json; nothing else in the file changes. Chats pick them up when they start, and most open chats on their own.';

  const top = node('div', 'manage-top');
  const pick = manageTargetPicker(targets);
  pick.value = target.id;
  const reload = node('button', 'btn btn-sm btn-ghost icon-only');
  reload.type = 'button';
  reload.appendChild(icon('refresh'));
  reload.title = 'Refresh';
  reload.setAttribute('aria-label', 'Refresh settings');
  top.append(pick, reload);
  const note = node('div', 'manage-note small');
  const body = node('div', 'manage-body');
  const status = node('div', 'manage-status small');
  sheet.append(top, note, body, status);
  const say = permSayTo(status);

  pick.addEventListener('change', () => {
    target = targets.find((t) => t.id === pick.value) || targets[0];
    load();
  });
  reload.addEventListener('click', () => load());

  async function load(message = '') {
    const showing = target;
    body.innerHTML = '';
    body.textContent = 'Reading settings…';
    say(message);
    const [res, picks] = await Promise.all([
      bridge.claudeSettingsList({ profileId: target.id, cwd }),
      bridge.claudeSettingsChoices({ profileId: target.id }),
    ]);
    if (showing !== target || !body.isConnected) return;
    // Without the lists the selects still offer Not set, the current value and Custom…
    choices = picks?.ok ? picks : null;
    if (!res.ok) {
      body.textContent = '';
      return say(res.error, true);
    }
    draw(res);
  }

  /** Save one setting (`value` null clears it); the answer is the fresh listing. */
  async function save(key, value, label, control) {
    if (control) control.disabled = true;
    say('Saving…');
    const r = await bridge.claudeSettingsSet({ profileId: target.id, cwd, key, value, base: current?.file?.stamp });
    if (control) control.disabled = false;
    if (!r.ok) {
      say(r.error, true);
      return;
    }
    draw(r);
    say(permChangeMessage(r, value === null ? `${label}: cleared.` : `${label}: saved.`, current));
  }

  function draw(res) {
    current = res;
    const bits = [`Writing to ${tilde(res.file.path)}.`];
    if (res.target.sharesLive) bits.push(`${res.target.label} also loads settings from ~/.claude; those win where both set a key.`);
    if (res.cwd) bits.push(`Effective settings for ${tilde(res.cwd)}.`);
    note.textContent = [...bits, ...(res.notes || [])].join(' ');
    body.innerHTML = '';
    if (res.file.error) {
      const warn = node('div', 'pf-error');
      warn.textContent = `${tilde(res.file.path)}: ${res.file.error}`;
      body.appendChild(warn);
    }
    for (const [title, fields] of CS_FIELDS) body.appendChild(csGroup(title, fields, res.values || {}, save, choices));
    body.appendChild(csEffective(res, say));
  }

  load();
}

/** One titled group of settings. */
function csGroup(title, fields, values, save, choices) {
  const form = node('div', 'manage-form cs-group');
  const h = node('h3');
  h.textContent = title;
  form.appendChild(h);
  for (const field of fields) form.appendChild(csField(field, values, save, choices));
  return form;
}

/** A label, its hint and its control for one setting. */
function csField([key, label, hint, kind, extra], values, save, choices) {
  const row = node('div', 'cs-field');
  const name = node('label', 'cs-label');
  name.textContent = label;
  const control = node('div', 'pf-row cs-control');
  const help = node('span', 'pf-hint');
  help.textContent = hint;
  row.append(name, control, help);
  const value = values[key];
  const id = `cs-${key}`;
  name.htmlFor = id;

  if (kind === 'bool' || kind === 'select') {
    const choices = kind === 'bool' ? CS_BOOL : extra;
    const s = permSelect(choices, value === undefined || value === null ? '' : String(value));
    s.id = id;
    s.addEventListener('change', () => {
      const v = s.value === '' ? null : kind === 'bool' ? s.value === 'true' : s.value;
      save(key, v, label, s);
    });
    control.appendChild(s);
  } else if (kind === 'choice') {
    control.appendChild(csChoice(id, key, value, extra, choices, label, save));
  } else if (kind === 'attribution') {
    control.appendChild(csAttribution(id, value, label, save));
  } else {
    const input = node('input', 'input cs-input');
    input.id = id;
    input.type = kind === 'number' ? 'number' : 'text';
    if (kind === 'number') input.min = '1';
    input.spellcheck = false;
    input.placeholder = extra?.placeholder || '';
    input.value = Array.isArray(value) ? value.join(', ') : value === undefined || value === null ? '' : String(value);
    if (extra?.list) {
      const list = node('datalist');
      list.id = `${id}-choices`;
      for (const v of extra.list) {
        const o = node('option');
        o.value = v;
        list.appendChild(o);
      }
      input.setAttribute('list', list.id);
      control.appendChild(list);
    }
    const button = node('button', 'btn btn-sm');
    button.type = 'button';
    button.textContent = 'Save';
    const submit = () => {
      const text = input.value.trim();
      if (!text) return save(key, null, label, button);
      if (kind === 'number') return save(key, Number(text), label, button);
      if (kind === 'list') return save(key, text.split(',').map((m) => m.trim()).filter(Boolean), label, button);
      return save(key, text, label, button);
    };
    button.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      submit();
    });
    help.textContent = `${hint} Leave empty and save to clear it.`;
    control.append(input, button);
  }
  return row;
}

/** The options a `choice` setting offers: [value, label, group], from the lists main sent. */
function csChoiceOptions(which, choices) {
  if (which === 'models') return (choices?.models || []).map((m) => [m.value, m.label, m.group]);
  const styles = choices?.styles || { builtIn: ['default', 'Explanatory', 'Learning'], user: [] };
  return [...styles.builtIn.map((n) => [n, n, 'Built in']), ...styles.user.map((n) => [n, n, 'Yours'])];
}

/**
 * A select of known values with Not set and Custom…. A saved value that is
 * not listed stays as its own option, so opening the sheet never loses it.
 * Custom… shows a text box and a Save button for any other value.
 */
function csChoice(id, key, value, extra, choices, label, save) {
  const wrap = node('div', 'cs-choice');
  const have = value === undefined || value === null ? '' : String(value);
  const s = node('select', 'input');
  s.id = id;
  const add = (parent, v, text) => {
    const o = node('option');
    o.value = v;
    o.textContent = text;
    parent.appendChild(o);
  };
  add(s, '', 'Not set');
  const known = new Set(['']);
  const groups = new Map();
  for (const [v, text, group] of csChoiceOptions(extra.choices, choices)) {
    if (known.has(v)) continue;
    known.add(v);
    if (!groups.has(group)) {
      const g = node('optgroup');
      g.label = group;
      groups.set(group, g);
      s.appendChild(g);
    }
    add(groups.get(group), v, text);
  }
  if (have && !known.has(have)) add(s, have, `${have} (current)`);
  add(s, CS_CUSTOM, 'Custom…');
  s.value = have;

  const custom = node('div', 'pf-row cs-choice-custom');
  const input = node('input', 'input cs-input');
  input.type = 'text';
  input.spellcheck = false;
  input.placeholder = extra.placeholder || '';
  input.setAttribute('aria-label', `${label}, custom value`);
  input.value = have && !known.has(have) ? have : '';
  const button = node('button', 'btn btn-sm');
  button.type = 'button';
  button.textContent = 'Save';
  custom.append(input, button);
  custom.hidden = true;
  const submit = () => save(key, input.value.trim() || null, label, button);
  button.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit();
  });
  s.addEventListener('change', () => {
    custom.hidden = s.value !== CS_CUSTOM;
    if (s.value === CS_CUSTOM) return input.focus();
    save(key, s.value === '' ? null : s.value, label, s);
  });
  wrap.append(s, custom);
  return wrap;
}

/** Attribution: Claude Code's default, hidden, or custom commit and pull request text. */
function csAttribution(id, value, label, save) {
  const wrap = node('div', 'cs-attribution');
  const isObj = value && typeof value === 'object';
  const hidden = value === false || (isObj && value.commit === '' && value.pr === '');
  const mode = value === undefined || value === null || value === true ? '' : hidden ? 'hidden' : 'custom';
  const s = permSelect([['', 'Claude Code\'s default'], ['hidden', 'Hidden'], ['custom', 'Custom text']], mode);
  s.id = id;
  const custom = node('div', 'cs-attribution-text');
  const area = (text, placeholder) => {
    const t = node('textarea', 'input cs-textarea');
    t.rows = 2;
    t.spellcheck = false;
    t.placeholder = placeholder;
    t.value = typeof text === 'string' ? text : '';
    return t;
  };
  const commit = area(isObj ? value.commit : '', 'Commit text, including any trailers. Empty hides it.');
  const pr = area(isObj ? value.pr : '', 'Pull request text. Empty hides it.');
  commit.setAttribute('aria-label', 'Attribution text for commits');
  pr.setAttribute('aria-label', 'Attribution text for pull requests');
  const button = node('button', 'btn btn-sm');
  button.type = 'button';
  button.textContent = 'Save text';
  button.addEventListener('click', () => save('attribution', { commit: commit.value, pr: pr.value }, label, button));
  custom.append(commit, pr, button);
  custom.hidden = mode !== 'custom';
  s.addEventListener('change', () => {
    custom.hidden = s.value !== 'custom';
    if (s.value === '') save('attribution', null, label, s);
    else if (s.value === 'hidden') save('attribution', false, label, s);
  });
  wrap.append(s, custom);
  return wrap;
}

/** The read-only list of every effective setting, its value (masked in main) and where it comes from. */
function csEffective(res, say) {
  const section = node('div', 'perm-section cs-effective');
  const head = node('div', 'perm-head');
  const h = node('h3');
  h.textContent = 'Effective settings';
  const help = node('span', 'muted small');
  help.textContent = 'What Claude Code uses after merging every settings file. Secret values are hidden.';
  head.append(h, help);
  section.appendChild(head);
  const list = node('div', 'manage-list');
  if (!res.effective?.length) {
    const empty = node('div', 'muted small perm-empty');
    empty.textContent = 'No settings found.';
    list.appendChild(empty);
  }
  for (const r of res.effective || []) {
    const row = node('div', 'manage-row');
    const name = node('code', 'manage-name perm-rule');
    name.textContent = r.key;
    const badge = node('span', `perm-badge perm-${r.source || 'other'}`);
    badge.textContent = r.sourceLabel;
    if (r.path) badge.title = tilde(r.path);
    row.append(name, badge);
    if (r.path) {
      const open = node('button', 'btn btn-ghost btn-sm');
      open.type = 'button';
      open.textContent = 'Open file';
      open.title = `Show ${tilde(r.path)} in the file browser`;
      open.addEventListener('click', async () => {
        const out = await bridge.reveal({ target: r.path });
        if (!out.ok) say(out.error, true);
      });
      row.appendChild(open);
    } else {
      row.appendChild(node('span'));
    }
    const value = node('span', 'manage-meta muted small cs-value');
    value.textContent = r.display;
    value.title = r.display;
    row.appendChild(value);
    list.appendChild(row);
  }
  section.appendChild(list);
  return section;
}

document.getElementById('claude-settings')?.addEventListener('click', () => openClaudeSettings());
