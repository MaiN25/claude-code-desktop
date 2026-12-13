'use strict';
/* Providers, the provider switch and the working folder. */

/* ---------------------------- profile + cwd ---------------------------- */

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
  providersView?.remove();
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  providersView = backdrop;
  const close = () => {
    backdrop.remove();
    providersView = null;
  };
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());

  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Providers';
  const sub = node('p', 'muted small');
  sub.textContent = `Where your chats run. Each provider can keep its own history folder. Secrets are encrypted ${IS_MAC ? 'with your Keychain' : 'for your user account'} and never shown again.`;
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.title = 'Close';
  x.addEventListener('click', close);
  head.append(h, x);
  sheet.append(head, sub);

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
    : { id: '', label: '', type: 'gateway', configDir: '', fields: {}, shareConnectors: true, keychainItem: '', hasStoredSecret: false };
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
  folder.addEventListener('input', () => (draft.configDir = folder.value));

  const share = node('input');
  share.type = 'checkbox';
  share.checked = draft.shareConnectors;
  share.addEventListener('change', () => (draft.shareConnectors = share.checked));
  field('Use the same connectors and plugins as ~/.claude', share);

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
    const payload = { ...draft, ...(clearSecret ? { secret: '' } : secret ? { secret } : {}) };
    delete payload.hasStoredSecret;
    const r = await bridge.saveProvider(payload);
    if (!r.ok) return (error.textContent = `${r.error}${r.remedy ? ' ' + r.remedy : ''}`);
    onSaved(r.id);
  });
  actions.append(importBtn, spacer, del, save);
  form.append(error, actions);
}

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
  state.env = info;
  const atHome = info.projectRoot === state.home;
  dom.envProject.textContent = atHome
    ? 'Home folder'
    : info.worktreeName
      ? `${info.projectName} ⟩ ${info.worktreeName}`
      : info.projectName;
  dom.envParent.textContent = atHome ? '~' : tilde(info.parentDir);
  dom.envBranch.textContent = info.branch || 'not a git repo';
  dom.slBranch.textContent = info.branch ? `⑂ ${info.branch}` : '';
}
