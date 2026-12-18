'use strict';
/*
 * The Plugins tab of the Connectors and plugins sheet (see manage.js): installed plugins with an
 * on/off switch and Uninstall, an install box that suggests plugins from the added marketplaces,
 * and the marketplaces themselves. `ctx` is the sheet's shared state from manage.js
 * (`body`, `status`, `target`, `ask`, `say`, `report`).
 */

async function drawManagePlugins(ctx) {
  const installBox = node('div', 'pf-row manage-install');
  const id = node('input', 'input');
  id.placeholder = 'plugin@marketplace';
  id.spellcheck = false;
  const listId = `manage-available-${Date.now()}`;
  const options = node('datalist');
  options.id = listId;
  id.setAttribute('list', listId);
  const scope = node('select', 'input manage-scope');
  for (const v of ['user', 'project', 'local']) {
    const o = node('option');
    o.value = v;
    o.textContent = v[0].toUpperCase() + v.slice(1);
    scope.appendChild(o);
  }
  scope.title = MANAGE_SCOPE_LINE;
  const install = node('button', 'btn btn-accent btn-sm');
  install.textContent = 'Install';
  installBox.append(id, options, scope, install);
  const list = node('div', 'manage-list');
  list.textContent = 'Reading plugins…';
  const mktTitle = node('div', 'session-group');
  mktTitle.textContent = 'Marketplaces';
  const mkts = node('div', 'manage-list');
  const mktBox = node('div', 'pf-row');
  const source = node('input', 'input');
  source.placeholder = 'owner/repo, a git URL, or a folder';
  source.spellcheck = false;
  const addMkt = node('button', 'btn btn-sm');
  addMkt.textContent = 'Add marketplace';
  mktBox.append(source, addMkt);
  ctx.body.append(installBox, list, mktTitle, mkts, mktBox);

  suggestAvailablePlugins(ctx, id, options);

  const showing = ctx.target;
  const res = await bridge.configPlugins(ctx.ask());
  if (showing !== ctx.target || !list.isConnected) return;
  if (!res.ok) return (list.textContent = res.error);
  list.innerHTML = '';
  if (!res.installed.length) list.textContent = 'No plugins installed here yet.';
  for (const p of res.installed) list.appendChild(managePluginRow(ctx, p));
  if (!res.marketplaces.length) mkts.textContent = 'No marketplaces added.';
  for (const m of res.marketplaces) mkts.appendChild(manageMarketplaceRow(ctx, m));

  install.addEventListener('click', async () => {
    const value = id.value.trim();
    if (!value) return;
    install.disabled = true;
    ctx.say(`Installing ${value}… this can take a minute.`);
    const r = await bridge.configInstallPlugin(ctx.ask({ id: value, scope: scope.value }));
    install.disabled = false;
    ctx.report(r, `Installed ${value}.`);
    if (r.ok) redrawManagePlugins(ctx);
  });
  addMkt.addEventListener('click', async () => {
    const value = source.value.trim();
    if (!value) return;
    addMkt.disabled = true;
    ctx.say(`Adding ${value}… this can take a minute.`);
    const r = await bridge.configAddMarketplace(ctx.ask({ source: value }));
    addMkt.disabled = false;
    ctx.report(r, `Added the marketplace${r.name ? ` ${r.name}` : ''}.`);
    if (r.ok) redrawManagePlugins(ctx);
  });
}

/** Fill the install box's suggestions with the available plugins, the first time it is focused. */
function suggestAvailablePlugins(ctx, id, options) {
  let loaded = false;
  id.addEventListener('focus', async () => {
    if (loaded) return;
    loaded = true;
    const r = await bridge.configAvailablePlugins(ctx.ask());
    if (!r.ok) return;
    for (const p of r.available) {
      const o = node('option');
      o.value = p.id;
      o.textContent = p.description ? `${p.name}: ${p.description}` : p.name;
      options.appendChild(o);
    }
  });
}

/** Draw the tab again after a change, keeping the status line. */
function redrawManagePlugins(ctx) {
  const keep = ctx.status.textContent;
  const err = ctx.status.classList.contains('error');
  ctx.body.innerHTML = '';
  drawManagePlugins(ctx);
  ctx.say(keep, err);
}

function managePluginRow(ctx, p) {
  const row = node('div', 'manage-row');
  const name = node('span', 'manage-name');
  name.textContent = p.id;
  name.title = p.summary || p.name;
  const meta = node('span', 'manage-meta muted small');
  meta.textContent = [p.scope, p.version, p.builtin ? 'built in' : '', p.projectPath ? tilde(p.projectPath) : '', p.summary].filter(Boolean).join(' · ');
  const sw = node('button', `switch switch-sm${p.enabled ? ' on' : ''}`);
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', String(p.enabled));
  sw.setAttribute('aria-label', `${p.id} enabled`);
  sw.addEventListener('click', async () => {
    sw.disabled = true;
    const enabled = !p.enabled;
    ctx.say(`${enabled ? 'Enabling' : 'Disabling'} ${p.id}…`);
    const r = await bridge.configPluginEnabled(ctx.ask({ id: p.id, scope: p.scope === 'managed' ? undefined : p.scope, enabled }));
    sw.disabled = false;
    ctx.report(r, `${p.id} is ${enabled ? 'on' : 'off'}.`);
    if (!r.ok) return;
    p.enabled = enabled;
    sw.classList.toggle('on', enabled);
    sw.setAttribute('aria-checked', String(enabled));
  });
  row.append(name, sw);
  if (!p.builtin && p.scope !== 'managed') row.appendChild(pluginUninstallButton(ctx, p, row));
  row.appendChild(meta);
  return row;
}

function pluginUninstallButton(ctx, p, row) {
  const remove = node('button', 'btn btn-ghost btn-sm btn-remove');
  remove.textContent = 'Uninstall';
  remove.addEventListener('click', async () => {
    const yes = await openDialog({
      title: `Uninstall ${p.id}?`,
      body: `Claude Code removes it from the ${p.scope} scope, with its saved data. You can install it again from its marketplace.`,
      okLabel: 'Uninstall',
      danger: true,
    });
    if (!yes) return;
    remove.disabled = true;
    ctx.say(`Uninstalling ${p.id}…`);
    const r = await bridge.configUninstallPlugin(ctx.ask({ id: p.id, scope: p.scope }));
    ctx.report(r, `Uninstalled ${p.id}.`);
    if (r.ok) row.remove();
    else remove.disabled = false;
  });
  return remove;
}

function manageMarketplaceRow(ctx, m) {
  const row = node('div', 'manage-row');
  const name = node('span', 'manage-name');
  name.textContent = m.name;
  const meta = node('span', 'manage-meta muted small');
  meta.textContent = [m.source, m.where].filter(Boolean).join(' · ');
  const remove = node('button', 'btn btn-ghost btn-sm btn-remove');
  remove.textContent = 'Remove';
  remove.addEventListener('click', async () => {
    const yes = await openDialog({
      title: `Remove the marketplace ${m.name}?`,
      body: 'Claude Code forgets it and uninstalls the plugins that came from it.',
      okLabel: 'Remove',
      danger: true,
    });
    if (!yes) return;
    remove.disabled = true;
    ctx.say(`Removing ${m.name}…`);
    const r = await bridge.configRemoveMarketplace(ctx.ask({ name: m.name }));
    ctx.report(r, `Removed ${m.name}.`);
    if (r.ok) redrawManagePlugins(ctx);
    else remove.disabled = false;
  });
  row.append(name, remove, meta);
  return row;
}
