'use strict';
/*
 * The Connectors and plugins sheet: add and remove connectors (MCP servers) for good, and
 * install, uninstall, enable and disable plugins and marketplaces, without a
 * terminal. Main runs Claude Code's own subcommands for every change
 * (claude-config.js), then brings running chats up to date.
 *
 * Secrets typed here (env values, headers) go to main once and are never
 * read back: the list shows only their names.
 */

let manageView = null;

/** Open the sheet, on `targetId` or the open chat's provider. */
async function openManageConfig(targetId) {
  const data = await bridge.configTargets();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  manageView?.remove();
  const { backdrop, sheet, sub } = openSheet({ title: 'Connectors and plugins', className: 'manage-sheet', onClose: () => (manageView = null) });
  manageView = backdrop;
  const cwd = state.cwd || '';
  const targets = data.targets;
  const chatProvider = currentProfileId();
  const isLive = (t) => Boolean(t && (t.live.mcp || t.live.plugins));
  let target =
    targets.find((t) => t.id === targetId) ||
    (() => {
      const t = targets.find((x) => x.id === chatProvider);
      if (!t) return targets[0];
      if (t.isDefault) return targets[0];
      return isLive(t) ? targets[0] : t;
    })();
  let tab = 'servers';

  sub.textContent = 'Changes are made by Claude Code itself and kept in its config. Chats that are open pick them up where they can.';

  const top = node('div', 'manage-top');
  const pick = node('select', 'input');
  for (const t of targets) {
    const o = node('option');
    o.value = t.id;
    o.textContent = t.isDefault && t.id !== '~' ? `${t.label} (uses ~/.claude)` : t.label;
    pick.appendChild(o);
  }
  pick.value = target.id;
  const tabs = node('div', 'segmented');
  const tabBtn = (id, label) => {
    const b = node('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => {
      tab = id;
      draw();
    });
    b.dataset.tab = id;
    return b;
  };
  tabs.append(tabBtn('servers', 'Connectors'), tabBtn('plugins', 'Plugins'));
  top.append(pick, tabs);
  const note = node('div', 'manage-note small');
  const body = node('div', 'manage-body');
  const status = node('div', 'manage-status small');
  sheet.append(top, note, body, status);

  pick.addEventListener('change', () => {
    target = targets.find((t) => t.id === pick.value) || targets[0];
    draw();
  });

  const say = (text, error = false) => {
    status.textContent = text || '';
    status.classList.toggle('error', Boolean(error));
  };
  /** Say how a change went, with notes from chats that could not take it. */
  const report = (result, done) => {
    if (!result.ok) return say(result.remedy ? `${result.error} ${result.remedy}` : result.error, true);
    const bits = [done];
    if (result.refreshed) bits.push(`Updated ${plural(result.refreshed, 'open chat')}.`);
    for (const n of result.notes || []) bits.push(n);
    say(bits.join(' '));
    refreshConnectors();
  };
  const scopeLine = 'User: every folder. Local: only this folder, just for you. Project: this folder\'s .mcp.json, shared with the repo.';

  function drawNote() {
    note.innerHTML = '';
    const bits = [];
    if (target.isDefault && target.id !== '~') bits.push(`${target.label} uses ~/.claude, so this is your own setup.`);
    if (isLive(target)) {
      const parts = [target.live.mcp && 'connectors', target.live.plugins && 'plugins'].filter(Boolean).join(' and ');
      bits.push(`${target.label} loads ${parts} live from ~/.claude: manage those there. What you add here applies to this provider only.`);
    }
    if (cwd) bits.push(`Folder for local and project scope: ${tilde(cwd)}.`);
    note.textContent = bits.join(' ');
    if (isLive(target)) {
      const go = node('button', 'link-btn');
      go.textContent = 'Manage ~/.claude';
      go.addEventListener('click', () => {
        target = targets[0];
        pick.value = target.id;
        draw();
      });
      note.append(' ', go);
    }
  }

  function draw() {
    for (const b of tabs.children) b.classList.toggle('active', b.dataset.tab === tab);
    drawNote();
    say('');
    body.innerHTML = '';
    if (tab === 'servers') drawServers();
    else drawPlugins();
  }

  const ask = (payload) => ({ profileId: target.id, cwd, ...payload });

  /* ------------------------------ MCP servers ------------------------------ */

  async function drawServers() {
    const list = node('div', 'manage-list');
    list.textContent = 'Reading connectors…';
    const actions = node('div', 'pf-actions');
    const check = node('button', 'btn btn-sm');
    check.textContent = 'Check health';
    check.title = 'Starts each connector once to see that it answers';
    const addBtn = node('button', 'btn btn-accent btn-sm');
    addBtn.textContent = 'Add connector';
    actions.append(check, node('div', 'spacer'), addBtn);
    const form = node('div', 'manage-form');
    form.hidden = true;
    body.append(actions, list, form);
    addBtn.addEventListener('click', () => {
      form.hidden = !form.hidden;
      if (!form.hidden && !form.children.length) drawServerForm(form, () => drawServers());
    });

    const showing = target;
    const res = await bridge.configServers(ask());
    if (showing !== target || !list.isConnected) return;
    if (!res.ok) return (list.textContent = res.error);
    // Live states from the open chat, when it has the same names.
    const live = new Map();
    if (state.conversationId) {
      const st = await bridge.getMcpStatus({ conversationId: state.conversationId });
      if (st?.ok) for (const s of st.servers) live.set(s.name, s.status);
    }
    const health = new Map();
    const render = () => {
      list.innerHTML = '';
      if (!res.servers.length) return (list.textContent = 'No connectors configured here yet.');
      for (const s of res.servers) list.appendChild(serverRow(s, health.get(s.name) || (live.has(s.name) ? { status: live.get(s.name), detail: 'in this chat' } : null)));
    };
    render();
    check.addEventListener('click', async () => {
      check.disabled = true;
      say('Checking servers…');
      const r = await bridge.configCheckServers(ask());
      check.disabled = false;
      if (!r.ok) return say(r.error, true);
      for (const h of r.health) health.set(h.name, h);
      say('');
      render();
    });
  }

  function serverRow(s, health) {
    const row = node('div', 'manage-row');
    const name = node('span', 'manage-name');
    name.textContent = s.name;
    const meta = node('span', 'manage-meta muted small');
    const SCOPE = { user: 'All folders', local: 'This folder, just you', project: 'Shared with this repo' };
    const KIND = { stdio: 'Local server', http: 'Remote (HTTP)', sse: 'Remote (SSE)' };
    meta.textContent = [SCOPE[s.scope] || s.scope, KIND[s.type] || s.type, s.type === 'stdio' ? '' : s.address].filter(Boolean).join(' · ');
    // The developer detail lives in a tooltip.
    const tech = [s.scope, s.type, s.address];
    if (s.argCount) tech.push(plural(s.argCount, 'arg'));
    if (s.envKeys.length) tech.push(`env: ${s.envKeys.join(', ')}`);
    if (s.headerKeys.length) tech.push(`headers: ${s.headerKeys.join(', ')}`);
    meta.title = tech.filter(Boolean).join(' · ');
    const chip = node('span', `status-chip ${health ? STATUS_CLASS(health.status) : ''}`);
    chip.textContent = health ? CHIP_LABEL[STATUS_CLASS(health.status)] || health.status : 'Not checked';
    if (health?.detail) chip.title = health.detail;
    const remove = node('button', 'btn btn-ghost btn-sm btn-remove');
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      const yes = await openDialog({
        title: `Remove ${s.name}?`,
        body: `Claude Code removes it from its ${s.scope} config${s.scope === 'project' ? ' (.mcp.json in this folder)' : ''}. Chats started from now on will not have it.`,
        okLabel: 'Remove',
        danger: true,
      });
      if (!yes) return;
      remove.disabled = true;
      say(`Removing ${s.name}…`);
      const r = await bridge.configRemoveServer(ask({ name: s.name, scope: s.scope }));
      report(r, `Removed ${s.name}.`);
      if (r.ok) row.remove();
      else remove.disabled = false;
    });
    row.append(name, chip, remove, meta);
    return row;
  }

  function drawServerForm(form, done) {
    const field = (label, input, hint) => {
      const wrap = node('label', 'pf-field');
      const l = node('span', 'pf-label');
      l.textContent = label;
      wrap.append(l, input);
      if (hint) wrap.appendChild(node('span', 'pf-hint')).textContent = hint;
      form.appendChild(wrap);
      return wrap;
    };
    const text = (placeholder) => {
      const i = node('input', 'input');
      i.type = 'text';
      i.placeholder = placeholder;
      i.spellcheck = false;
      return i;
    };
    const select = (options, value) => {
      const s = node('select', 'input');
      for (const [v, label] of options) {
        const o = node('option');
        o.value = v;
        o.textContent = label;
        s.appendChild(o);
      }
      s.value = value;
      return s;
    };
    const name = text('e.g. github');
    field('Name', name, 'Letters, digits, ".", "_" and "-".');
    const scope = select([['user', 'All folders'], ['local', 'This folder, just you'], ['project', 'Shared with this repo (.mcp.json)']], 'user');
    field('Scope', scope, scopeLine);
    const transport = select([['stdio', 'Local server (runs a command)'], ['http', 'Remote (HTTP)'], ['sse', 'Remote (SSE)']], 'stdio');
    field('Transport', transport);
    const command = text('e.g. npx');
    const commandField = field('Command', command);
    const args = node('textarea', 'input manage-args');
    args.placeholder = 'One argument per line';
    args.rows = 3;
    args.spellcheck = false;
    const argsField = field('Arguments', args);
    const url = text('https://…');
    const urlField = field('URL', url);
    const env = pairsEditor('NAME');
    const envField = field('Environment', env.el, 'Values are passed to Claude Code once and never shown again.');
    const headers = pairsEditor('Header-Name');
    const headersField = field('Headers', headers.el, 'Values are passed to Claude Code once and never shown again.');
    const sync = () => {
      const stdio = transport.value === 'stdio';
      commandField.hidden = !stdio;
      argsField.hidden = !stdio;
      envField.hidden = !stdio;
      urlField.hidden = stdio;
      headersField.hidden = stdio;
    };
    transport.addEventListener('change', sync);
    sync();

    const error = node('div', 'pf-error');
    const actions = node('div', 'pf-actions');
    const save = node('button', 'btn btn-accent btn-sm');
    save.textContent = 'Add server';
    actions.append(node('div', 'spacer'), save);
    form.append(error, actions);
    save.addEventListener('click', async () => {
      const stdio = transport.value === 'stdio';
      const payload = ask({
        name: name.value.trim(),
        scope: scope.value,
        transport: transport.value,
        ...(stdio
          ? { command: command.value.trim(), args: args.value.split('\n').map((a) => a.trim()).filter(Boolean), env: env.read() }
          : { url: url.value.trim(), headers: headers.read() }),
      });
      save.disabled = true;
      error.textContent = '';
      say(`Adding ${payload.name}…`);
      const r = await bridge.configAddServer(payload);
      save.disabled = false;
      if (!r.ok) {
        error.textContent = r.remedy ? `${r.error} ${r.remedy}` : r.error;
        return say('');
      }
      // Typed secrets leave the page with the form.
      form.innerHTML = '';
      form.hidden = true;
      report(r, `Added ${r.name} (${r.scope}).`);
      done();
    });
  }

  /** Rows of name and hidden value. `read()` gives `[{ key, value }]`. */
  function pairsEditor(placeholder) {
    const el = node('div', 'manage-pairs');
    const rows = node('div');
    const more = node('button', 'link-btn');
    more.type = 'button';
    more.textContent = 'Add another';
    const addRow = () => {
      const row = node('div', 'pf-row');
      const k = node('input', 'input');
      k.placeholder = placeholder;
      k.spellcheck = false;
      const v = node('input', 'input');
      v.type = 'password';
      v.placeholder = 'value';
      v.autocomplete = 'off';
      const x = node('button', 'btn btn-ghost btn-sm');
      x.type = 'button';
      x.appendChild(icon('close', { size: 14 }));
      x.title = 'Remove';
      x.setAttribute('aria-label', 'Remove');
      x.addEventListener('click', () => row.remove());
      row.append(k, v, x);
      rows.appendChild(row);
    };
    more.addEventListener('click', addRow);
    el.append(rows, more);
    return {
      el,
      read: () => [...rows.children].map((r) => {
        const [k, v] = r.querySelectorAll('input');
        return { key: k.value.trim(), value: v.value };
      }).filter((p) => p.key || p.value),
    };
  }

  /* -------------------------------- plugins -------------------------------- */

  async function drawPlugins() {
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
    scope.title = scopeLine;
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
    body.append(installBox, list, mktTitle, mkts, mktBox);

    let loadedAvailable = false;
    id.addEventListener('focus', async () => {
      if (loadedAvailable) return;
      loadedAvailable = true;
      const r = await bridge.configAvailablePlugins(ask());
      if (!r.ok) return;
      for (const p of r.available) {
        const o = node('option');
        o.value = p.id;
        o.textContent = p.description ? `${p.name}: ${p.description}` : p.name;
        options.appendChild(o);
      }
    });

    const showing = target;
    const res = await bridge.configPlugins(ask());
    if (showing !== target || !list.isConnected) return;
    if (!res.ok) return (list.textContent = res.error);
    list.innerHTML = '';
    if (!res.installed.length) list.textContent = 'No plugins installed here yet.';
    for (const p of res.installed) list.appendChild(pluginRow(p));
    if (!res.marketplaces.length) mkts.textContent = 'No marketplaces added.';
    for (const m of res.marketplaces) mkts.appendChild(marketplaceRow(m));

    install.addEventListener('click', async () => {
      const value = id.value.trim();
      if (!value) return;
      install.disabled = true;
      say(`Installing ${value}… this can take a minute.`);
      const r = await bridge.configInstallPlugin(ask({ id: value, scope: scope.value }));
      install.disabled = false;
      report(r, `Installed ${value}.`);
      if (r.ok) drawPluginsAgain();
    });
    addMkt.addEventListener('click', async () => {
      const value = source.value.trim();
      if (!value) return;
      addMkt.disabled = true;
      say(`Adding ${value}… this can take a minute.`);
      const r = await bridge.configAddMarketplace(ask({ source: value }));
      addMkt.disabled = false;
      report(r, `Added the marketplace${r.name ? ` ${r.name}` : ''}.`);
      if (r.ok) drawPluginsAgain();
    });
  }

  const drawPluginsAgain = () => {
    const keep = status.textContent;
    const err = status.classList.contains('error');
    body.innerHTML = '';
    drawPlugins();
    say(keep, err);
  };

  function pluginRow(p) {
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
      say(`${enabled ? 'Enabling' : 'Disabling'} ${p.id}…`);
      const r = await bridge.configPluginEnabled(ask({ id: p.id, scope: p.scope === 'managed' ? undefined : p.scope, enabled }));
      sw.disabled = false;
      report(r, `${p.id} is ${enabled ? 'on' : 'off'}.`);
      if (!r.ok) return;
      p.enabled = enabled;
      sw.classList.toggle('on', enabled);
      sw.setAttribute('aria-checked', String(enabled));
    });
    row.append(name, sw);
    if (!p.builtin && p.scope !== 'managed') {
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
        say(`Uninstalling ${p.id}…`);
        const r = await bridge.configUninstallPlugin(ask({ id: p.id, scope: p.scope }));
        report(r, `Uninstalled ${p.id}.`);
        if (r.ok) row.remove();
        else remove.disabled = false;
      });
      row.appendChild(remove);
    }
    row.appendChild(meta);
    return row;
  }

  function marketplaceRow(m) {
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
      say(`Removing ${m.name}…`);
      const r = await bridge.configRemoveMarketplace(ask({ name: m.name }));
      report(r, `Removed ${m.name}.`);
      if (r.ok) drawPluginsAgain();
      else remove.disabled = false;
    });
    row.append(name, remove, meta);
    return row;
  }

  draw();
}
