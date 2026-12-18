'use strict';
/*
 * The Permissions sheet: the allow, ask and deny rules a provider and folder
 * get, where each comes from, and the default permission mode. Rules in your
 * user settings.json and the folder's settings.local.json can be added and
 * removed here; main edits only the `permissions` key of those two files
 * (permissions.js), and refuses when a file changed since the sheet read it.
 * Project, managed, shared and session rules are listed read only.
 */

let permissionsView = null;

const PERM_LISTS = [
  ['allow', 'Allow', 'Run without asking.'],
  ['ask', 'Ask', 'Always ask first, even when another rule or the mode would allow it.'],
  ['deny', 'Deny', 'Never run. Deny wins over ask and allow.'],
];

const MODE_LABELS = {
  default: 'Ask each time',
  acceptEdits: 'Accept edits, ask for the rest',
  auto: 'Auto: Claude Code decides',
  plan: 'Plan mode',
  dontAsk: 'Don\'t ask: deny what is not allowed',
  bypassPermissions: 'Bypass (no prompts)',
};

/** Open the sheet, on `targetId` or the open chat's provider, for the open folder. */
async function openPermissions(targetId) {
  const data = await bridge.configTargets();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  permissionsView?.remove();
  const { backdrop, sheet, sub } = openSheet({ title: 'Permissions', className: 'manage-sheet perm-sheet', onClose: () => (permissionsView = null) });
  permissionsView = backdrop;
  const cwd = state.cwd || '';
  const targets = data.targets;
  let target = initialPermTarget(targets, targetId);
  let current = null;

  sub.textContent = 'Rules decide which tools run without asking, which always ask, and which never run. The app changes only the permissions in your user settings and this folder\'s local settings.';

  const { top, pick, reload } = permTargetBar(targets, target);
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

  // Main uses the open chat only when it runs on the same config folder and folder.
  const ask = (payload = {}) => ({ profileId: target.id, cwd, conversationId: state.conversationId || null, ...payload });

  async function load(message = '') {
    const showing = target;
    body.innerHTML = '';
    body.textContent = 'Reading rules…';
    say(message);
    const res = await bridge.permissionsList(ask());
    if (showing !== target || !body.isConnected) return;
    if (!res.ok) {
      body.textContent = '';
      return say(res.error, true);
    }
    draw(res);
  }

  /** Send one change; the answer is the fresh listing. */
  async function change(payload, done, button) {
    const base = current?.files?.[payload.scope]?.stamp;
    if (button) button.disabled = true;
    say('Saving…');
    const r = await bridge.permissionsChange(ask({ ...payload, base }));
    if (button) button.disabled = false;
    if (!r.ok) {
      say(r.error, true);
      return false;
    }
    const message = permChangeMessage(r, done, current);
    draw(r);
    say(message);
    return true;
  }

  function draw(res) {
    current = res;
    permFillNote(note, res, () => {
      target = targets[0];
      pick.value = target.id;
      load();
    });
    permFillBody(body, res, change, say);
  }

  load();
}

/** The provider the sheet opens on: the asked-for one, else the open chat's if it has its own setup, else ~/.claude. */
function initialPermTarget(targets, targetId) {
  const chatProvider = currentProfileId();
  return targets.find((t) => t.id === targetId) || targets.find((t) => t.id === chatProvider && !t.isDefault) || targets[0];
}

/** Rebuild the sheet body: the three rule lists, the add form, the mode form, then file errors. */
function permFillBody(body, res, change, say) {
  body.innerHTML = '';
  for (const [list, label, hint] of PERM_LISTS) body.appendChild(permSection(res, list, label, hint, change));
  body.appendChild(permAddForm(res, change, say));
  body.appendChild(permModeForm(res, change));
  body.append(...permFileErrors(res));
}

/** The status-line writer: `say(text, isError)`. */
function permSayTo(status) {
  return (text, error = false) => {
    status.textContent = text || '';
    status.classList.toggle('error', Boolean(error));
  };
}

/** What to say after a saved change: `done`, chats updated, and notes not already shown. */
function permChangeMessage(r, done, current) {
  const bits = [done];
  if (r.refreshed) bits.push(`Updated ${plural(r.refreshed, 'open chat')}.`);
  for (const n of r.notes || []) if (!current?.notes?.includes(n)) bits.push(n);
  return bits.join(' ');
}

/** A warning line for each settings file that could not be read or parsed. */
function permFileErrors(res) {
  return ['user', 'local']
    .map((scope) => res.files[scope])
    .filter((f) => f?.error)
    .map((f) => {
      const warn = node('div', 'pf-error');
      warn.textContent = `${tilde(f.path)}: ${f.error}`;
      return warn;
    });
}

/** The provider picker and the refresh button. */
function permTargetBar(targets, target) {
  const top = node('div', 'manage-top');
  const pick = node('select', 'input');
  for (const t of targets) {
    const o = node('option');
    o.value = t.id;
    o.textContent = t.isDefault && t.id !== '~' ? `${t.label} (uses ~/.claude)` : t.label;
    pick.appendChild(o);
  }
  pick.value = target.id;
  const reload = node('button', 'btn btn-sm');
  reload.type = 'button';
  reload.classList.add('btn-ghost', 'icon-only');
  reload.appendChild(icon('refresh'));
  reload.title = 'Refresh';
  reload.setAttribute('aria-label', 'Refresh rules');
  top.append(pick, reload);
  return { top, pick, reload };
}

/** The line under the picker; `showShared` runs from the "Show ~/.claude" link, offered when the provider shares those rules. */
function permFillNote(note, res, showShared) {
  note.innerHTML = '';
  const bits = [];
  if (res.cwd) bits.push(`Folder: ${tilde(res.cwd)}.`);
  else bits.push('Open a folder to see and change its rules.');
  if (res.target.shared) bits.push(`${res.target.label} also loads your rules from ~/.claude${res.target.sharesLive ? '' : ' (as of its last sync)'}.`);
  for (const n of res.notes || []) bits.push(n);
  note.textContent = bits.join(' ');
  if (!res.target.shared) return;
  const go = node('button', 'link-btn');
  go.textContent = 'Show ~/.claude';
  go.addEventListener('click', showShared);
  note.append(' ', go);
}

/** One list (allow, ask or deny) with its rules. */
function permSection(res, list, label, hint, change) {
  const section = node('div', 'perm-section');
  const head = node('div', 'perm-head');
  const h = node('h3');
  h.textContent = label;
  const help = node('span', 'muted small');
  help.textContent = hint;
  head.append(h, help);
  section.appendChild(head);
  const rows = res.rules.filter((r) => r.list === list);
  const listEl = node('div', 'manage-list');
  if (!rows.length) {
    const empty = node('div', 'muted small perm-empty');
    empty.textContent = 'No rules.';
    listEl.appendChild(empty);
  }
  for (const r of rows) listEl.appendChild(permRuleRow(r, label, change));
  section.appendChild(listEl);
  return section;
}

function permRuleRow(r, listLabel, change) {
  const row = node('div', 'manage-row');
  // Plain description first; the rule's own syntax is a hint underneath.
  const d = r.description;
  const plain = d ? `${d.prefix}${d.emphasis}${d.suffix}`.trim() : '';
  const name = node(plain ? 'span' : 'code', 'manage-name perm-rule');
  name.textContent = plain || r.display;
  name.title = r.display;
  const badge = node('span', `perm-badge perm-${r.scope}`);
  badge.textContent = r.scopeLabel;
  if (r.path) badge.title = tilde(r.path);
  row.append(name, badge);
  if (r.editable) {
    const remove = node('button', 'btn btn-ghost btn-sm btn-remove');
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      const file = r.scope === 'user' ? 'your user settings' : 'this folder\'s local settings';
      const yes = await openDialog({
        title: `Remove ${r.display}?`,
        body: `It comes out of the ${listLabel} list in ${file} (${tilde(r.path)}). Nothing else in the file changes.`,
        okLabel: 'Remove',
        danger: true,
      });
      if (!yes) return;
      await change({ scope: r.scope, op: 'remove', list: r.list, rule: r.rule }, `Removed ${r.display}.`, remove);
    });
    row.appendChild(remove);
  } else {
    const ro = node('span', 'muted small perm-ro');
    ro.textContent = 'read only';
    ro.title = r.readOnly || '';
    row.appendChild(ro);
  }
  const meta = node('span', 'manage-meta muted small');
  const bits = [];
  if (plain) {
    const syntax = node('code', 'perm-syntax');
    syntax.textContent = r.display;
    meta.append(syntax);
  }
  if (r.notInEffect) bits.push('Not applied: your organization allows only its own rules.');
  if (!r.editable && r.readOnly) bits.push(r.readOnly);
  if (bits.length) meta.append(`${plain ? ' · ' : ''}${bits.join(' · ')}`);
  if (bits.length || plain) row.appendChild(meta);
  return row;
}

function permSelect(options, value) {
  const s = node('select', 'input');
  for (const [v, label] of options) {
    const o = node('option');
    o.value = v;
    o.textContent = label;
    s.appendChild(o);
  }
  s.value = value;
  return s;
}

const permScopeOptions = (res) => [['user', `User (${tilde(res.files.user?.path || '')})`], ...(res.cwd ? [['local', 'Folder (local): .claude/settings.local.json']] : [])];

function permAddForm(res, change, say) {
  const form = node('div', 'manage-form perm-add');
  const title = node('h3');
  title.textContent = 'Add a rule';
  const row = node('div', 'pf-row');
  const list = permSelect(PERM_LISTS.map(([v, l]) => [v, l]), 'allow');
  const scope = permSelect(permScopeOptions(res), res.cwd ? 'local' : 'user');
  const text = node('input', 'input perm-input');
  text.type = 'text';
  text.placeholder = 'Rule, such as Bash(npm test:*)';
  text.spellcheck = false;
  const add = node('button', 'btn btn-accent btn-sm');
  add.textContent = 'Add';
  row.append(list, scope, text, add);
  const hint = node('span', 'pf-hint');
  hint.textContent = 'Rule syntax: a tool name, or a tool with a pattern in brackets. Examples: Bash(npm test:*), Read(~/notes/**), WebFetch(domain:example.com), mcp__server__tool.';
  const submit = async () => {
    const rule = text.value.trim();
    if (!rule) return say('Type a rule first.', true);
    const label = PERM_LISTS.find(([v]) => v === list.value)[1];
    await change({ scope: scope.value, op: 'add', list: list.value, rule }, `Added ${rule} to ${label}.`, add);
  };
  add.addEventListener('click', submit);
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
  form.append(title, row, hint);
  return form;
}

function permModeForm(res, change) {
  const form = node('div', 'manage-form perm-mode');
  const title = node('h3');
  title.textContent = 'Default permission mode';
  const row = node('div', 'pf-row');
  const scope = permSelect(permScopeOptions(res), 'user');
  const modes = [['', 'Not set'], ...res.modeChoices.map((m) => [m, MODE_LABELS[m] || m])];
  const mode = permSelect(modes, res.modes.user || '');
  const save = node('button', 'btn btn-sm');
  save.textContent = 'Save';
  scope.addEventListener('change', () => (mode.value = res.modes[scope.value] || ''));
  save.addEventListener('click', () => {
    const label = mode.value ? MODE_LABELS[mode.value] || mode.value : 'not set';
    change({ scope: scope.value, op: 'mode', mode: mode.value || null }, `Default mode: ${label}.`, save);
  });
  row.append(scope, mode, save);
  const where = [['user', 'user'], ['local', 'folder (local)'], ['project', 'project'], ['shared', 'from ~/.claude'], ['managed', 'managed']]
    .filter(([k]) => res.modes[k])
    .map(([k, l]) => `${l}: ${MODE_LABELS[res.modes[k]] || res.modes[k]}`);
  const hint = node('span', 'pf-hint');
  hint.textContent = `${where.length ? `Set now: ${where.join(', ')}. ` : ''}This is the mode Claude Code starts in, in the terminal and other tools. Chats in this app start in the mode picked below the message box.`;
  form.append(title, row, hint);
  return form;
}
