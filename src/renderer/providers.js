'use strict';
/* Providers, the provider switch and the working folder. */

/* ------------------------------ providers ------------------------------ */

const providerOf = (id) => state.profiles.find((p) => p.id === id) || null;
const providerLabel = (id) => providerOf(id)?.label || id;
/** Two-letter badge for a sidebar row: "AI" for a subscription, else the name's start. */
function providerBadge(id) {
  const p = providerOf(id);
  if (p?.type === 'claude-ai') return 'AI';
  return String(p?.label || id).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
}

/** Provider ids your saved groups, pins or archive still use but no provider has. */
function orphanProviderIds() {
  const keys = [...state.groups.flatMap((g) => g.sessions), ...state.pinned, ...state.archived];
  const known = new Set(state.profiles.map((p) => p.id));
  return [...new Set(keys.map((k) => String(k).split(':')[0]))].filter((id) => id && !known.has(id));
}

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

let providersView = null;

async function openProviders(editId = null) {
  const data = await bridge.listProviders();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  // A reopen replaces the sheet in place, without running its close.
  providersView?.remove();
  const { backdrop, sheet, sub, close } = openSheet({ title: 'Providers', onClose: () => (providersView = null) });
  providersView = backdrop;
  sub.textContent = `Where your chats run. Each provider can keep its own history folder. Secrets are encrypted ${IS_MAC ? 'with your Keychain' : 'for your user account'} and never shown again.`;

  const layout = node('div', 'providers-layout');
  const list = node('div', 'providers-list');
  const form = node('div', 'providers-form');
  layout.append(list, form);
  sheet.appendChild(layout);

  const health = new Map(data.health.map((p) => [p.id, p]));
  const showForm = (provider) => {
    for (const row of list.querySelectorAll('.provider-row')) row.classList.toggle('active', row.dataset.id === (provider?.id || ''));
    renderProviderForm(form, provider, data, { onSaved: async (id) => { await reloadProfiles(); openProviders(id); }, onClose: close });
  };
  for (const p of data.providers) {
    const row = node('button', 'provider-row');
    row.dataset.id = p.id;
    const name = node('span', 'provider-name');
    name.textContent = p.label;
    const kind = node('span', 'provider-kind');
    kind.textContent = data.types[p.type]?.label || p.type;
    const ok = health.get(p.id)?.ok;
    const dot = node('span', `status-dot ${ok ? 'live' : 'bad'}`);
    dot.title = ok ? 'Ready' : health.get(p.id)?.reason || 'Not ready';
    row.append(dot, name, kind);
    row.addEventListener('click', () => showForm(p));
    list.appendChild(row);
  }
  const add = node('button', 'provider-row add');
  add.textContent = '+ Add provider';
  add.addEventListener('click', () => showForm(null));
  list.appendChild(add);
  showForm(data.providers.find((p) => p.id === editId) || data.providers[0]);
}

function renderProviderForm(form, provider, data, { onSaved, onClose }) {
  form.innerHTML = '';
  const isNew = !provider;
  const draft = provider
    ? JSON.parse(JSON.stringify(provider))
    : {
        id: '', label: '', type: 'gateway', configDir: '', fields: {}, keychainItem: '', hasStoredSecret: false,
        sync: { mode: 'manual', parts: Object.fromEntries(data.syncParts.map((p) => [p.id, true])), lastSyncedAt: null },
      };
  if (!draft.sync) draft.sync = { mode: 'manual', parts: {}, lastSyncedAt: null };
  let secret;
  let clearSecret = false;

  const field = (labelText, input, hint) => {
    const wrap = node('label', 'pf-field');
    const l = node('span', 'pf-label');
    l.textContent = labelText;
    wrap.append(l, input);
    if (hint) {
      const h = node('span', 'pf-hint');
      h.textContent = hint;
      wrap.appendChild(h);
    }
    form.appendChild(wrap);
    return input;
  };
  const text = (value, placeholder = '', type = 'text') => {
    const i = node('input', 'input');
    i.type = type;
    i.value = value || '';
    i.placeholder = placeholder;
    i.spellcheck = false;
    return i;
  };

  const name = field('Name', text(draft.label, 'e.g. Work gateway'));
  name.addEventListener('input', () => (draft.label = name.value));

  const type = node('select', 'input');
  for (const [key, t] of Object.entries(data.types)) {
    const o = node('option');
    o.value = key;
    o.textContent = t.label;
    type.appendChild(o);
  }
  type.value = draft.type;
  type.disabled = !isNew;
  field('Type', type, isNew ? null : 'The type is fixed once saved; add a new provider to change it.');
  type.addEventListener('change', () => {
    draft.type = type.value;
    renderTypeFields();
  });

  if (isNew) {
    const orphans = orphanProviderIds();
    const id = field('ID (optional)', text('', 'made from the name'), orphans.length
      ? `Your groups and pins still refer to: ${orphans.join(', ')}. Use one of those ids to bring those chats back under this provider.`
      : 'Chats are filed under this id. Leave empty unless you are re-creating an old provider.');
    id.addEventListener('input', () => (draft.id = id.value.trim()));
  }

  const folder = text(draft.configDir, '~/.claude (shared with the CLI)');
  const dl = node('datalist');
  dl.id = 'pf-dirs';
  for (const dir of ['~/.claude', ...data.unlinkedDirs.map(tilde)]) {
    const o = node('option');
    o.value = dir;
    dl.appendChild(o);
  }
  folder.setAttribute('list', 'pf-dirs');
  form.appendChild(dl);
  field('History folder', folder, data.unlinkedDirs.length
    ? `Found history not linked to a provider: ${data.unlinkedDirs.map(tilde).join(', ')}`
    : 'A separate folder keeps this provider’s chats and login apart.');
  folder.addEventListener('input', () => {
    draft.configDir = folder.value;
    renderSync();
  });

  const syncBox = node('fieldset', 'pf-sync');
  form.appendChild(syncBox);
  // The choices as last saved: Sync now copies with these, not unsaved edits.
  const savedSync = JSON.stringify({ mode: draft.sync.mode, parts: draft.sync.parts });
  let syncNote = null;

  /** Your setup from ~/.claude: what to copy into this provider's own folder, and when. */
  function renderSync() {
    syncBox.innerHTML = '';
    const legend = node('legend', 'pf-label');
    legend.textContent = 'Your setup from ~/.claude';
    syncBox.appendChild(legend);
    const isDefault = isDefaultConfigDir(draft.configDir);
    syncBox.disabled = isDefault;
    syncBox.classList.toggle('disabled', isDefault);
    if (isDefault) {
      const p = node('p', 'pf-hint');
      p.textContent = 'Uses your default folder: nothing to sync.';
      syncBox.appendChild(p);
      return;
    }

    const mode = node('select', 'input');
    for (const [value, label] of [['manual', 'Only when I choose Sync'], ['auto', 'Automatically at every chat start']]) {
      const o = node('option');
      o.value = value;
      o.textContent = label;
      mode.appendChild(o);
    }
    mode.value = draft.sync.mode === 'auto' ? 'auto' : 'manual';
    mode.addEventListener('change', () => (draft.sync.mode = mode.value));
    const modeWrap = node('label', 'pf-field');
    const ml = node('span', 'pf-label');
    ml.textContent = 'Copy it';
    modeWrap.append(ml, mode);
    syncBox.appendChild(modeWrap);

    const parts = node('div', 'pf-sync-parts');
    for (const part of data.syncParts) {
      const wrap = node('label', 'pf-sync-part');
      const c = node('input');
      c.type = 'checkbox';
      c.checked = Boolean(draft.sync.parts[part.id]);
      c.addEventListener('change', () => (draft.sync.parts[part.id] = c.checked));
      const l = node('span');
      l.textContent = part.label;
      const h = node('span', 'pf-hint');
      h.textContent = part.hint;
      wrap.append(c, l, h);
      parts.appendChild(wrap);
    }
    syncBox.appendChild(parts);

    const row = node('div', 'pf-sync-row');
    const last = node('span', 'pf-hint');
    last.textContent = draft.sync.lastSyncedAt ? `Last synced: ${relativeTime(draft.sync.lastSyncedAt)}` : 'Never synced';
    if (draft.sync.lastSyncedAt) last.title = new Date(draft.sync.lastSyncedAt).toLocaleString();
    row.appendChild(last);
    if (!isNew) {
      const now = node('button', 'btn btn-sm');
      now.textContent = 'Sync now';
      now.title = 'Copy the chosen parts as last saved into this provider’s folder now.';
      // Sync works on the saved folder: while that is still the default, there is nothing to sync yet.
      if (provider && isDefaultConfigDir(provider.configDir)) {
        now.disabled = true;
        now.title = 'Save the new history folder first.';
      }
      now.addEventListener('click', async (e) => {
        e.preventDefault();
        now.disabled = true;
        now.textContent = 'Syncing…';
        const r = await bridge.syncProviderSetup({ id: draft.id });
        const one = r.ok ? r.results?.find((x) => x.id === draft.id) || r.results?.[0] : null;
        const saved = r.ok ? r.providers?.find((p) => p.id === draft.id) : null;
        if (saved?.sync?.lastSyncedAt) draft.sync.lastSyncedAt = saved.sync.lastSyncedAt;
        const unsaved = JSON.stringify({ mode: draft.sync.mode, parts: draft.sync.parts }) !== savedSync || (provider && draft.configDir !== provider.configDir);
        syncNote = {
          ok: Boolean(one?.ok),
          message: r.ok ? one?.message || 'Synced.' : r.error || 'Could not sync.',
          details: [...(one?.warnings || []), ...(one?.skipped || []), ...(unsaved ? ['Synced with the saved choices: save to use your changes.'] : [])],
        };
        renderSync();
      });
      row.appendChild(now);
    }
    syncBox.appendChild(row);

    if (syncNote) {
      const note = node('div', `pf-sync-note${syncNote.ok ? '' : ' bad'}`);
      const m = node('div');
      m.textContent = syncNote.message;
      note.appendChild(m);
      if (syncNote.details.length) {
        const ul = node('ul');
        for (const d of syncNote.details) {
          const li = node('li');
          li.textContent = d;
          ul.appendChild(li);
        }
        note.appendChild(ul);
      }
      syncBox.appendChild(note);
    }
  }
  renderSync();

  const typeBox = node('div', 'pf-type');
  form.appendChild(typeBox);

  function renderTypeFields() {
    typeBox.innerHTML = '';
    const into = (labelText, input, hint) => {
      const wrap = node('label', 'pf-field');
      const l = node('span', 'pf-label');
      l.textContent = labelText;
      wrap.append(l, input);
      if (hint) {
        const hh = node('span', 'pf-hint');
        hh.textContent = hint;
        wrap.appendChild(hh);
      }
      typeBox.appendChild(wrap);
    };
    if (draft.type === 'claude-ai') {
      const p = node('p', 'pf-hint');
      p.textContent = `Uses the Claude Code login stored in the history folder. Sign in once in ${IS_MAC ? 'Terminal' : 'a terminal window'}.`;
      typeBox.appendChild(p);
      if (!isNew) {
        const signIn = node('button', 'btn btn-sm');
        signIn.textContent = 'Sign in…';
        signIn.addEventListener('click', async () => {
          const r = await bridge.providerSignIn({ id: draft.id });
          if (r.ok) p.textContent = `Opened ${IS_MAC ? 'Terminal' : 'a terminal window'}: ${r.command}. Come back once it says you are signed in.`;
        });
        typeBox.appendChild(signIn);
      }
    }
    for (const spec of PROVIDER_FIELDS[draft.type] || []) {
      if (spec.secret) {
        const i = text('', draft.hasStoredSecret ? '•••••• stored — leave empty to keep' : spec.placeholder, 'password');
        i.autocomplete = 'off';
        i.addEventListener('input', () => (secret = i.value));
        into(spec.label, i);
        if (draft.hasStoredSecret) {
          const c = node('input');
          c.type = 'checkbox';
          c.addEventListener('change', () => (clearSecret = c.checked));
          into('Remove the stored secret', c);
        }
      } else if (spec.check) {
        const c = node('input');
        c.type = 'checkbox';
        c.checked = Boolean(draft.fields[spec.key]);
        c.addEventListener('change', () => (draft.fields[spec.key] = c.checked));
        into(spec.label, c);
      } else if (spec.top) {
        const i = text(draft[spec.key], spec.placeholder);
        i.addEventListener('input', () => (draft[spec.key] = i.value));
        into(spec.label, i);
      } else {
        const i = spec.area ? node('textarea', 'input') : text('', spec.placeholder);
        if (spec.area) {
          i.rows = 2;
          i.placeholder = spec.placeholder;
        }
        i.value = draft.fields[spec.key] || '';
        i.addEventListener('input', () => (draft.fields[spec.key] = i.value));
        into(spec.label, i);
      }
    }
    if (draft.type !== 'claude-ai') {
      const models = node('details', 'pf-models');
      const s = node('summary');
      s.textContent = 'Model names (optional)';
      models.appendChild(s);
      // Gateways and clouds rename models (a vendor prefix, a version suffix).
      // A pattern fills all three tiers at once from the current Claude ids.
      const patternWrap = node('div', 'pf-pattern');
      const pattern = text('', 'e.g. myvendor-{model}  or  {model}-v1');
      const fill = node('button', 'btn btn-sm');
      fill.textContent = 'Fill';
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
        renderTypeFields();
      });
      show();
      const pl = node('span', 'pf-label');
      pl.textContent = 'Name pattern';
      const row = node('div', 'pf-row');
      row.append(pattern, fill);
      patternWrap.append(pl, row, preview);
      models.appendChild(patternWrap);
      for (const spec of MODEL_FIELDS) {
        const wrap = node('label', 'pf-field');
        const l = node('span', 'pf-label');
        l.textContent = spec.label;
        const i = text(draft.fields[spec.key], spec.placeholder || '');
        i.addEventListener('input', () => (draft.fields[spec.key] = i.value));
        wrap.append(l, i);
        models.appendChild(wrap);
      }
      if (MODEL_FIELDS.some((m) => draft.fields[m.key])) models.open = true;
      typeBox.appendChild(models);
    }
  }
  renderTypeFields();

  const error = node('div', 'pf-error');
  const actions = node('div', 'pf-actions');
  const importBtn = node('button', 'btn btn-ghost btn-sm');
  importBtn.textContent = 'Import from env file…';
  importBtn.title = 'Fill fields from a KEY=VALUE file, such as an existing shell setup. Secrets in it are not read.';
  importBtn.addEventListener('click', async () => {
    const r = await bridge.importProviderEnv();
    if (!r.ok) return;
    Object.assign(draft.fields, r.fields);
    if (r.keychainItem && !draft.keychainItem) draft.keychainItem = r.keychainItem;
    renderTypeFields();
    error.textContent = `Filled ${Object.keys(r.fields).length} field(s). Check them, then save.`;
  });
  const spacer = node('div', 'spacer');
  const del = node('button', 'btn btn-ghost btn-sm danger');
  del.textContent = 'Delete';
  del.hidden = isNew;
  del.addEventListener('click', async () => {
    const ok = await askConfirm(`Delete ${draft.label}?`, 'Its history folder and chats stay on disk; only this provider entry goes.', 'Delete provider');
    if (!ok) return;
    const r = await bridge.deleteProvider({ id: draft.id });
    if (!r.ok) return (error.textContent = r.error);
    await reloadProfiles();
    openProviders();
  });
  const save = node('button', 'btn btn-accent btn-sm');
  save.textContent = isNew ? 'Add provider' : 'Save';
  save.addEventListener('click', async () => {
    const payload = {
      ...draft,
      sync: { mode: draft.sync.mode, parts: { ...draft.sync.parts } },
      ...(clearSecret ? { secret: '' } : secret ? { secret } : {}),
    };
    delete payload.hasStoredSecret;
    delete payload.shareConnectors;
    const r = await bridge.saveProvider(payload);
    if (!r.ok) return (error.textContent = `${r.error}${r.remedy ? ' ' + r.remedy : ''}`);
    await onSaved(r.id);
    if (r.synced?.message) {
      const extra = [...(r.synced.warnings || []), ...(r.synced.skipped || [])].join('\n');
      showResult(r.synced.message, extra || undefined);
    }
  });
  actions.append(importBtn, spacer, del, save);
  form.append(error, actions);
}

/** True for an empty folder (the default) or one that is ~/.claude itself. */
function isDefaultConfigDir(dir) {
  const t = tilde(String(dir || '').trim()).replace(/\\/g, '/').replace(/\/+$/, '');
  return !t || t === '~/.claude';
}

/** Copy your setup from ~/.claude into every provider with a folder of its own. */
async function syncSetupToAll() {
  const r = await bridge.syncProviderSetup({});
  if (!r.ok) return showBanner(r.error || 'Could not sync your setup.');
  const results = r.results || [];
  const lines = results.map((x) => x.message);
  const details = results.flatMap((x) => [...(x.warnings || []), ...(x.skipped || [])]);
  const [first, ...rest] = lines;
  const remedy = [...rest, ...details].join('\n') || undefined;
  if (results.some((x) => !x.ok)) showBanner(first, remedy);
  else showResult(first, remedy);
}

/* ---------------------------- profile + cwd ---------------------------- */

/** Re-read providers and their health after the setup screen changed them. */
async function reloadProfiles() {
  const boot = await bridge.bootstrap();
  state.profiles = boot.profiles;
  if (!providerOf(state.profileId)) state.profileId = state.profiles.find((p) => p.ok)?.id || state.profiles[0]?.id || null;
  renderProfileSwitch();
  state.sidebarSig = '';
  await refreshSessions();
}

function renderProfileSwitch() {
  dom.profileSwitch.innerHTML = '';
  for (const profile of state.profiles) {
    const button = node('button');
    button.textContent = profile.label;
    if (profile.id === state.profileId) button.classList.add('active');
    if (!profile.ok) {
      button.classList.add('unavailable');
      button.title = `${profile.reason}${profile.remedy ? '\n' + profile.remedy : ''}`;
    } else {
      button.title = `Config: ${tilde(profile.configDir)}`;
    }
    button.addEventListener('click', () => selectProfile(profile));
    dom.profileSwitch.appendChild(button);
  }
  const manage = node('button', 'manage-providers');
  manage.textContent = '⚙︎';
  manage.title = `Set up providers${shortcutLabel('providers') ? ` (${shortcutLabel('providers')})` : ''}`;
  manage.setAttribute('aria-label', 'Set up providers');
  manage.addEventListener('click', () => openProviders(state.profileId));
  dom.profileSwitch.appendChild(manage);
  const active = state.profiles.find((p) => p.id === state.profileId);
  dom.envBackend.textContent = active ? active.label : '';
}

async function selectProfile(profile) {
  if (profile.id === state.profileId) return;
  if (!profile.ok) return showBanner(profile.reason, profile.remedy);

  state.profileId = profile.id;
  state.models = [];
  renderModelPicker();
  renderProfileSwitch();
  clearBanner();
  await bridge.setPrefs({ lastProfile: profile.id });
  await newChat({ keepFolder: true, notice: `Switched to ${profile.label}. New chat started.` });
}

async function setCwd(dir) {
  state.cwd = dir;
  dom.cwdText.textContent = tilde(dir);
  dom.cwdBtn.title = dir;
  dom.slCwd.textContent = tilde(dir);
  await refreshEnv();
}

async function refreshEnv() {
  const info = await bridge.envInfo({ cwd: state.cwd });
  if (!info.ok) return;
  const atHome = info.projectRoot === state.home;
  dom.envProject.textContent = atHome
    ? 'Home folder'
    : info.worktreeName
      ? `${info.projectName} ⟩ ${info.worktreeName}`
      : info.projectName;
  dom.envParent.textContent = atHome ? '~' : tilde(info.parentDir);
  dom.envParent.title = atHome ? '' : info.parentDir || '';
  dom.envBranch.textContent = info.branch || 'not a git repo';
  dom.slBranch.textContent = info.branch ? `⑂ ${info.branch}` : '';
}
