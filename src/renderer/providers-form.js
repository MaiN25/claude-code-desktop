'use strict';
/*
 * The provider editor, the form half of the Providers sheet (the sheet and its list are in
 * providers.js): name, type, chat folder, setup sync, the type's connection fields and model
 * names, then Import, Delete and Save. The draft is edited in memory and only saved with Save.
 * Secrets typed here go to main once and are never shown again.
 */

const PROVIDER_FIELDS = {
  'claude-ai': [],
  'api-key': [{ secret: true, label: 'API key', placeholder: 'sk-ant-…' }],
  bedrock: [
    { key: 'region', label: 'AWS region', placeholder: 'us-east-1' },
    { key: 'awsProfile', label: 'AWS profile (optional)', placeholder: 'default chain if empty' },
  ],
  vertex: [
    { key: 'region', label: 'Region', placeholder: 'us-east5' },
    { key: 'projectId', label: 'Project id', placeholder: 'my-gcp-project' },
  ],
  gateway: [
    { key: 'baseUrl', label: 'Base URL', placeholder: 'https://gateway.example.com/anthropic' },
    { secret: true, label: 'Token', placeholder: IS_MAC ? 'stored encrypted in the Keychain' : 'stored encrypted for your user account' },
    // Reading a named Keychain item is macOS only.
    ...(IS_MAC ? [{ key: 'keychainItem', top: true, label: 'Or read the token from a Keychain item', placeholder: 'Keychain item name' }] : []),
    { key: 'headers', label: 'Extra headers (optional)', placeholder: 'x-header-name: value', area: true },
    { key: 'disableBetas', label: 'Turn off experimental betas (some gateways reject them)', check: true },
  ],
};
/** Current Claude model ids, the {model} a name pattern expands to. */
const CURRENT_MODEL_IDS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };

const MODEL_FIELDS = [
  { key: 'model', label: 'Default model', placeholder: 'leave empty for the CLI default' },
  { key: 'opusModel', label: 'Opus model id' },
  { key: 'sonnetModel', label: 'Sonnet model id' },
  { key: 'haikuModel', label: 'Haiku model id' },
];

function renderProviderForm(form, provider, data, { onSaved }) {
  form.innerHTML = '';
  const isNew = !provider;
  const draft = provider
    ? JSON.parse(JSON.stringify(provider))
    : {
        id: '', label: '', type: 'gateway', configDir: '', fields: {}, keychainItem: '', hasStoredSecret: false,
        sync: { mode: 'manual', parts: Object.fromEntries(data.syncParts.map((p) => [p.id, true])), lastSyncedAt: null },
      };
  if (!draft.sync) draft.sync = { mode: 'manual', parts: {}, lastSyncedAt: null };
  // The secret typed here stays out of the draft until save.
  const secret = { value: undefined, clear: false };

  const typeBox = node('div', 'pf-type');
  const renderTypeFields = () => providerTypeFields(typeBox, draft, { isNew, secret, rerender: renderTypeFields });
  let renderSync = null;

  providerIdentityFields(form, draft, data, isNew, renderTypeFields);
  providerFolderField(form, draft, data, () => renderSync());
  renderSync = providerSyncSection(form, draft, data, provider);
  form.appendChild(typeBox);
  renderTypeFields();
  providerFormActions(form, draft, { isNew, secret, onSaved, rerender: renderTypeFields });
}

/** An element holding plain text. */
function pfEl(tag, className, text) {
  const el = node(tag, className);
  el.textContent = text;
  return el;
}

/** One labelled row of the provider form, added to `container`: label, control, optional hint. Returns the control. */
function pfField(container, labelText, input, hint) {
  const wrap = node('label', 'pf-field');
  wrap.append(pfEl('span', 'pf-label', labelText), input);
  if (hint) wrap.appendChild(pfEl('span', 'pf-hint', hint));
  container.appendChild(wrap);
  return input;
}

function pfText(value, placeholder = '', type = 'text') {
  const i = node('input', 'input');
  i.type = type;
  i.value = value || '';
  i.placeholder = placeholder;
  i.spellcheck = false;
  return i;
}

function pfCheckbox(checked, onChange) {
  const c = node('input');
  c.type = 'checkbox';
  c.checked = Boolean(checked);
  c.addEventListener('change', () => onChange(c.checked));
  return c;
}

/** A select of `[value, label]` pairs. */
function pfSelect(choices, value) {
  const select = node('select', 'input');
  for (const [key, label] of choices) {
    const o = pfEl('option', null, label);
    o.value = key;
    select.appendChild(o);
  }
  select.value = value;
  return select;
}

/** Name, type (fixed once saved) and, for a new provider, its id. */
function providerIdentityFields(form, draft, data, isNew, onTypeChange) {
  const name = pfField(form, 'Name', pfText(draft.label, 'e.g. Work gateway'));
  name.addEventListener('input', () => (draft.label = name.value));

  const type = pfSelect(Object.entries(data.types).map(([key, t]) => [key, t.label]), draft.type);
  type.disabled = !isNew;
  pfField(form, 'Type', type, isNew ? null : 'The type is fixed once saved; add a new provider to change it.');
  type.addEventListener('change', () => {
    draft.type = type.value;
    onTypeChange();
  });

  if (!isNew) return;
  const orphans = orphanProviderIds();
  const id = pfField(form, 'ID (optional)', pfText('', 'made from the name'), orphans.length
    ? `Your groups and pins still refer to: ${orphans.join(', ')}. Use one of those ids to bring those chats back under this provider.`
    : 'Chats are filed under this id. Leave empty unless you are re-creating an old provider.');
  id.addEventListener('input', () => (draft.id = id.value.trim()));
}

/** The history folder, suggesting folders with history no provider links to. */
function providerFolderField(form, draft, data, onChange) {
  const folder = pfText(draft.configDir, '~/.claude (shared with the CLI)');
  const dl = node('datalist');
  dl.id = 'pf-dirs';
  for (const dir of ['~/.claude', ...data.unlinkedDirs.map(tilde)]) {
    const o = node('option');
    o.value = dir;
    dl.appendChild(o);
  }
  folder.setAttribute('list', 'pf-dirs');
  form.appendChild(dl);
  pfField(form, 'Where chats are stored', folder, data.unlinkedDirs.length
    ? `Found history not linked to a provider: ${data.unlinkedDirs.map(tilde).join(', ')}`
    : 'A separate folder keeps this provider’s chats and login apart.');
  folder.addEventListener('input', () => {
    draft.configDir = folder.value;
    onChange();
  });
}

/** Your setup from ~/.claude: what to copy into this provider's own folder, and when. Returns its re-render. */
function providerSyncSection(form, draft, data, provider) {
  const box = node('fieldset', 'pf-sync');
  form.appendChild(box);
  // The choices as last saved: Sync now copies with these, not unsaved edits.
  const savedSync = JSON.stringify({ mode: draft.sync.mode, parts: draft.sync.parts });
  let syncNote = null;

  const render = () => {
    box.innerHTML = '';
    box.appendChild(pfEl('legend', 'pf-label', 'Your setup from ~/.claude'));
    const isDefault = isDefaultConfigDir(draft.configDir);
    box.disabled = isDefault;
    box.classList.toggle('disabled', isDefault);
    if (isDefault) {
      box.appendChild(pfEl('p', 'pf-hint', 'Uses your default folder: nothing to sync.'));
      return;
    }

    const mode = pfSelect([['auto', 'Live from ~/.claude at every chat start'], ['manual', 'Only when I choose Sync (a copy)']],
      draft.sync.mode === 'auto' ? 'auto' : 'manual');
    mode.addEventListener('change', () => (draft.sync.mode = mode.value));
    pfField(box, 'Load it', mode);

    const parts = node('div', 'pf-sync-parts');
    for (const part of data.syncParts) {
      const wrap = node('label', 'pf-sync-part');
      const check = pfCheckbox(draft.sync.parts[part.id], (on) => (draft.sync.parts[part.id] = on));
      wrap.append(check, pfEl('span', null, part.label), pfEl('span', 'pf-hint', part.hint));
      parts.appendChild(wrap);
    }
    box.appendChild(parts);

    const row = node('div', 'pf-sync-row');
    const last = pfEl('span', 'pf-hint', draft.sync.lastSyncedAt ? `Last synced: ${relativeTime(draft.sync.lastSyncedAt)}` : 'Never synced');
    if (draft.sync.lastSyncedAt) last.title = new Date(draft.sync.lastSyncedAt).toLocaleString();
    row.appendChild(last);
    const changed = draft.sync.mode === 'manual' && provider?.sync?.changed;
    if (changed?.length) {
      const hint = pfEl('span', 'pf-hint', `~/.claude changed since: ${changed.join(', ')}`);
      hint.title = 'Choose Sync now to copy the changes.';
      row.appendChild(hint);
    }
    if (provider) row.appendChild(providerSyncNowButton(draft, provider, savedSync, (note) => { syncNote = note; render(); }));
    box.appendChild(row);

    if (syncNote) box.appendChild(providerSyncNote(syncNote));
  };
  render();
  return render;
}

/** The "Sync now" button: copies the saved choices, then hands `showNote` the outcome to display. */
function providerSyncNowButton(draft, provider, savedSync, showNote) {
  const now = pfEl('button', 'btn btn-sm', 'Sync now');
  now.title = 'Copy the chosen parts as last saved into this provider’s folder now.';
  // Sync works on the saved folder: while that is still the default, there is nothing to sync yet.
  if (isDefaultConfigDir(provider.configDir)) {
    now.disabled = true;
    now.title = 'Save the new chat folder first.';
  }
  now.addEventListener('click', async (e) => {
    e.preventDefault();
    now.disabled = true;
    now.textContent = 'Syncing…';
    const r = await bridge.syncProviderSetup({ id: draft.id });
    const one = r.ok ? r.results?.find((x) => x.id === draft.id) || r.results?.[0] : null;
    const saved = r.ok ? r.providers?.find((p) => p.id === draft.id) : null;
    if (saved?.sync?.lastSyncedAt) draft.sync.lastSyncedAt = saved.sync.lastSyncedAt;
    const unsaved = JSON.stringify({ mode: draft.sync.mode, parts: draft.sync.parts }) !== savedSync || draft.configDir !== provider.configDir;
    showNote({
      ok: Boolean(one?.ok),
      message: r.ok ? one?.message || 'Synced.' : r.error || 'Could not sync.',
      details: [...(one?.warnings || []), ...(one?.skipped || []), ...(unsaved ? ['Synced with the saved choices: save to use your changes.'] : [])],
    });
  });
  return now;
}

/** The result line under the sync controls, with any warnings as a list. */
function providerSyncNote({ ok, message, details }) {
  const note = node('div', `pf-sync-note${ok ? '' : ' bad'}`);
  note.appendChild(pfEl('div', null, message));
  if (details.length) {
    const ul = node('ul');
    for (const d of details) ul.appendChild(pfEl('li', null, d));
    note.appendChild(ul);
  }
  return note;
}

/** The fields the provider's type needs (connection, secret, options) and its model names. */
function providerTypeFields(box, draft, { isNew, secret, rerender }) {
  box.innerHTML = '';
  if (draft.type === 'claude-ai') providerSignIn(box, draft, isNew);
  for (const spec of PROVIDER_FIELDS[draft.type] || []) {
    if (spec.secret) {
      providerSecretField(box, spec, draft, secret);
    } else if (spec.check) {
      pfField(box, spec.label, pfCheckbox(draft.fields[spec.key], (on) => (draft.fields[spec.key] = on)));
    } else {
      // A `top` value belongs to the provider itself rather than its fields.
      const target = spec.top ? draft : draft.fields;
      const i = spec.area ? node('textarea', 'input') : pfText(target[spec.key], spec.placeholder);
      if (spec.area) {
        i.rows = 2;
        i.placeholder = spec.placeholder;
        i.value = target[spec.key] || '';
      }
      i.addEventListener('input', () => (target[spec.key] = i.value));
      pfField(box, spec.label, i);
    }
  }
  if (draft.type !== 'claude-ai') providerModelNames(box, draft, rerender);
}

/** A subscription signs in through the CLI's own login, in a terminal. */
function providerSignIn(box, draft, isNew) {
  const where = IS_MAC ? 'Terminal' : 'a terminal window';
  const p = pfEl('p', 'pf-hint', `Uses the Claude Code login stored in the chat folder. Sign in once in ${where}.`);
  box.appendChild(p);
  if (isNew) return;
  const signIn = pfEl('button', 'btn btn-sm', 'Sign in…');
  signIn.addEventListener('click', async () => {
    const r = await bridge.providerSignIn({ id: draft.id });
    if (r.ok) p.textContent = `Opened ${where}: ${r.command}. Come back once it says you are signed in.`;
  });
  box.appendChild(signIn);
}

/** An API key or token: never shown, only replaced or removed. */
function providerSecretField(box, spec, draft, secret) {
  const i = pfText('', draft.hasStoredSecret ? '•••••• stored — leave empty to keep' : spec.placeholder, 'password');
  i.autocomplete = 'off';
  i.addEventListener('input', () => (secret.value = i.value));
  pfField(box, spec.label, i);
  if (draft.hasStoredSecret) pfField(box, 'Remove the stored secret', pfCheckbox(false, (on) => (secret.clear = on)));
}

/** Model names, filled one by one or all at once from a pattern. */
function providerModelNames(box, draft, rerender) {
  const models = node('details', 'pf-models');
  models.appendChild(pfEl('summary', null, 'Model names (optional)'));
  // Gateways and clouds rename models (a vendor prefix, a version suffix).
  // A pattern fills all three tiers at once from the current Claude ids.
  const patternWrap = node('div', 'pf-pattern');
  const pattern = pfText('', 'e.g. myvendor-{model}  or  {model}-v1');
  const fill = pfEl('button', 'btn btn-sm', 'Fill');
  const preview = node('span', 'pf-hint');
  const show = () => {
    const p = pattern.value.trim();
    preview.textContent = p.includes('{model}')
      ? `Sonnet → ${p.replace('{model}', CURRENT_MODEL_IDS.sonnet)}`
      : 'Use {model} where the Claude model id goes, e.g. claude-sonnet-5-5.';
  };
  pattern.addEventListener('input', show);
  fill.addEventListener('click', (e) => {
    e.preventDefault();
    const p = pattern.value.trim();
    if (!p.includes('{model}')) return show();
    for (const tier of ['opus', 'sonnet', 'haiku']) {
      // Keep a context marker such as [1m] that was on the old name.
      const marker = /\[[^\]]+\]$/.exec(draft.fields[`${tier}Model`] || '')?.[0] || '';
      draft.fields[`${tier}Model`] = p.replace('{model}', CURRENT_MODEL_IDS[tier]) + marker;
    }
    if (!draft.fields.model) draft.fields.model = draft.fields.sonnetModel;
    rerender();
  });
  show();
  const row = node('div', 'pf-row');
  row.append(pattern, fill);
  patternWrap.append(pfEl('span', 'pf-label', 'Name pattern'), row, preview);
  models.appendChild(patternWrap);
  for (const spec of MODEL_FIELDS) {
    const i = pfField(models, spec.label, pfText(draft.fields[spec.key], spec.placeholder || ''));
    i.addEventListener('input', () => (draft.fields[spec.key] = i.value));
  }
  if (MODEL_FIELDS.some((m) => draft.fields[m.key])) models.open = true;
  box.appendChild(models);
}

/** Import, Delete and Save, with the line that reports their errors. */
function providerFormActions(form, draft, { isNew, secret, onSaved, rerender }) {
  const error = node('div', 'pf-error');
  const importBtn = pfEl('button', 'btn btn-ghost btn-sm', 'Import settings from a file…');
  importBtn.title = 'Fill fields from a KEY=VALUE file, such as an existing shell setup. Secrets in it are not read.';
  importBtn.addEventListener('click', async () => {
    const r = await bridge.importProviderEnv();
    if (!r.ok) return;
    Object.assign(draft.fields, r.fields);
    if (r.keychainItem && !draft.keychainItem) draft.keychainItem = r.keychainItem;
    rerender();
    error.textContent = `Filled ${Object.keys(r.fields).length} field(s). Check them, then save.`;
  });
  const del = pfEl('button', 'btn btn-ghost btn-sm danger', 'Delete');
  del.hidden = isNew;
  del.addEventListener('click', async () => {
    const ok = await askConfirm(`Delete ${draft.label}?`, 'Its chat folder and chats stay on disk; only this provider entry goes.', 'Delete provider');
    if (!ok) return;
    const r = await bridge.deleteProvider({ id: draft.id });
    if (!r.ok) return (error.textContent = r.error);
    await reloadProfiles();
    openProviders();
  });
  const save = pfEl('button', 'btn btn-accent btn-sm', isNew ? 'Add provider' : 'Save');
  save.addEventListener('click', async () => {
    const payload = {
      ...draft,
      sync: { mode: draft.sync.mode, parts: { ...draft.sync.parts } },
      ...(secret.clear ? { secret: '' } : secret.value ? { secret: secret.value } : {}),
    };
    delete payload.hasStoredSecret;
    const r = await bridge.saveProvider(payload);
    if (!r.ok) return (error.textContent = `${r.error}${r.remedy ? ' ' + r.remedy : ''}`);
    await onSaved(r.id);
    if (r.synced?.message) {
      const extra = [...(r.synced.warnings || []), ...(r.synced.skipped || [])].join('\n');
      showResult(r.synced.message, extra || undefined);
    }
  });
  const actions = node('div', 'pf-actions');
  actions.append(importBtn, node('div', 'spacer'), del, save);
  form.append(error, actions);
}

/** True for an empty folder (the default) or one that is ~/.claude itself. */
function isDefaultConfigDir(dir) {
  const t = tilde(String(dir || '').trim()).replace(/\\/g, '/').replace(/\/+$/, '');
  return !t || t === '~/.claude';
}
