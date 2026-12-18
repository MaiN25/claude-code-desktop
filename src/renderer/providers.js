'use strict';
/*
 * Providers: the Providers sheet (list of providers, with the editor of providers-form.js
 * beside it), the provider switch in the chat header and the working folder.
 */

/* ------------------------------ providers ------------------------------ */

const providerOf = (id) => state.profiles.find((p) => p.id === id) || null;
const providerLabel = (id) => providerOf(id)?.label || id;

/** Provider ids your saved groups, pins or archive still use but no provider has. */
function orphanProviderIds() {
  const keys = [...state.groups.flatMap((g) => g.sessions), ...state.pinned, ...state.archived];
  const known = new Set(state.profiles.map((p) => p.id));
  return [...new Set(keys.map((k) => String(k).split(':')[0]))].filter((id) => id && !known.has(id));
}

let providersView = null;

async function openProviders(editId = null) {
  const data = await bridge.listProviders();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  // A reopen replaces the sheet in place, without running its close.
  providersView?.remove();
  const { backdrop, sheet, sub } = openSheet({ title: 'Providers', onClose: () => (providersView = null) });
  providersView = backdrop;
  sub.textContent = `Where your chats run. Each provider can keep its chats in its own folder. Secrets are encrypted ${IS_MAC ? 'with your Keychain' : 'for your user account'} and never shown again.`;

  const layout = node('div', 'providers-layout');
  const list = node('div', 'providers-list');
  const form = node('div', 'providers-form');
  layout.append(list, form);
  sheet.appendChild(layout);

  const health = new Map(data.health.map((p) => [p.id, p]));
  const showForm = (provider) => {
    for (const row of list.querySelectorAll('.provider-row')) row.classList.toggle('active', row.dataset.id === (provider?.id || ''));
    renderProviderForm(form, provider, data, { onSaved: async (id) => { await reloadProfiles(); openProviders(id); } });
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
  add.textContent = 'Add provider';
  add.addEventListener('click', () => showForm(null));
  list.appendChild(add);
  showForm(data.providers.find((p) => p.id === editId) || data.providers[0]);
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
  const active = state.profiles.find((p) => p.id === state.profileId);
  // One chip with the current provider; its menu lists every provider, then "Manage providers…".
  const chip = node('button', 'chip provider-chip');
  chip.type = 'button';
  const name = node('span');
  name.textContent = active ? active.label : 'No provider';
  chip.append(name, icon('chevron-down', { size: 12 }));
  chip.title = 'Provider for new chats';
  chip.setAttribute('aria-haspopup', 'menu');
  chip.addEventListener('click', () => {
    const shortcut = shortcutLabel('providers');
    openMenu(chip, [
      { heading: 'Provider' },
      ...state.profiles.map((profile) => ({
        label: profile.label,
        hint: profile.id === state.profileId ? 'Current' : profile.ok ? '' : 'Unavailable',
        action: () => selectProfile(profile),
      })),
      'sep',
      { label: 'Manage providers…', hint: shortcut || '', action: () => openProviders(state.profileId) },
    ]);
  });
  dom.profileSwitch.appendChild(chip);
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
  dom.slCwd.title = `${dir}\nClick to copy path`;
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
