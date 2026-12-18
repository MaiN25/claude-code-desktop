'use strict';
/*
 * The Connectors tab of the Connectors and plugins sheet (see manage.js): list the connectors
 * (MCP servers) of the chosen provider with their health, remove one, and add one. `ctx` is
 * the sheet's shared state from manage.js (`body`, `target`, `ask`, `say`, `report`). Secrets
 * typed in the form go to main once and are cleared from the page after saving.
 */

async function drawManageServers(ctx) {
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
  ctx.body.append(actions, list, form);
  addBtn.addEventListener('click', () => {
    form.hidden = !form.hidden;
    if (!form.hidden && !form.children.length) drawManageServerForm(ctx, form, () => drawManageServers(ctx));
  });

  const showing = ctx.target;
  const res = await bridge.configServers(ctx.ask());
  if (showing !== ctx.target || !list.isConnected) return;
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
    for (const s of res.servers) list.appendChild(manageServerRow(ctx, s, health.get(s.name) || (live.has(s.name) ? { status: live.get(s.name), detail: 'in this chat' } : null)));
  };
  render();
  check.addEventListener('click', async () => {
    check.disabled = true;
    ctx.say('Checking servers…');
    const r = await bridge.configCheckServers(ctx.ask());
    check.disabled = false;
    if (!r.ok) return ctx.say(r.error, true);
    for (const h of r.health) health.set(h.name, h);
    ctx.say('');
    render();
  });
}

const MANAGE_SCOPE_NAMES = { user: 'All folders', local: 'This folder, just you', project: 'Shared with this repo' };
const MANAGE_KIND_NAMES = { stdio: 'Local server', http: 'Remote (HTTP)', sse: 'Remote (SSE)' };

function manageServerRow(ctx, s, health) {
  const row = node('div', 'manage-row');
  const name = node('span', 'manage-name');
  name.textContent = s.name;
  const meta = node('span', 'manage-meta muted small');
  meta.textContent = [MANAGE_SCOPE_NAMES[s.scope] || s.scope, MANAGE_KIND_NAMES[s.type] || s.type, s.type === 'stdio' ? '' : s.address].filter(Boolean).join(' · ');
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
    ctx.say(`Removing ${s.name}…`);
    const r = await bridge.configRemoveServer(ctx.ask({ name: s.name, scope: s.scope }));
    ctx.report(r, `Removed ${s.name}.`);
    if (r.ok) row.remove();
    else remove.disabled = false;
  });
  row.append(name, chip, remove, meta);
  return row;
}

/** The add-connector form: its fields, then the Add button. */
function drawManageServerForm(ctx, form, done) {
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
  const f = {};
  f.name = text('e.g. github');
  field('Name', f.name, 'Letters, digits, ".", "_" and "-".');
  f.scope = select([['user', 'All folders'], ['local', 'This folder, just you'], ['project', 'Shared with this repo (.mcp.json)']], 'user');
  field('Scope', f.scope, MANAGE_SCOPE_LINE);
  f.transport = select([['stdio', 'Local server (runs a command)'], ['http', 'Remote (HTTP)'], ['sse', 'Remote (SSE)']], 'stdio');
  field('Transport', f.transport);
  f.command = text('e.g. npx');
  const commandField = field('Command', f.command);
  f.args = node('textarea', 'input manage-args');
  f.args.placeholder = 'One argument per line';
  f.args.rows = 3;
  f.args.spellcheck = false;
  const argsField = field('Arguments', f.args);
  f.url = text('https://…');
  const urlField = field('URL', f.url);
  f.env = managePairsEditor('NAME');
  const envField = field('Environment', f.env.el, 'Values are passed to Claude Code once and never shown again.');
  f.headers = managePairsEditor('Header-Name');
  const headersField = field('Headers', f.headers.el, 'Values are passed to Claude Code once and never shown again.');
  const sync = () => {
    const stdio = f.transport.value === 'stdio';
    commandField.hidden = !stdio;
    argsField.hidden = !stdio;
    envField.hidden = !stdio;
    urlField.hidden = stdio;
    headersField.hidden = stdio;
  };
  f.transport.addEventListener('change', sync);
  sync();

  const error = node('div', 'pf-error');
  const actions = node('div', 'pf-actions');
  const save = node('button', 'btn btn-accent btn-sm');
  save.textContent = 'Add server';
  actions.append(node('div', 'spacer'), save);
  form.append(error, actions);
  save.addEventListener('click', () => saveManageServer(ctx, f, { form, save, error, done }));
}

/** Send the form's connector to main; on success clear the form (typed secrets leave the page with it). */
async function saveManageServer(ctx, f, { form, save, error, done }) {
  const stdio = f.transport.value === 'stdio';
  const payload = ctx.ask({
    name: f.name.value.trim(),
    scope: f.scope.value,
    transport: f.transport.value,
    ...(stdio
      ? { command: f.command.value.trim(), args: f.args.value.split('\n').map((a) => a.trim()).filter(Boolean), env: f.env.read() }
      : { url: f.url.value.trim(), headers: f.headers.read() }),
  });
  save.disabled = true;
  error.textContent = '';
  ctx.say(`Adding ${payload.name}…`);
  const r = await bridge.configAddServer(payload);
  save.disabled = false;
  if (!r.ok) {
    error.textContent = r.remedy ? `${r.error} ${r.remedy}` : r.error;
    return ctx.say('');
  }
  form.innerHTML = '';
  form.hidden = true;
  ctx.report(r, `Added ${r.name} (${r.scope}).`);
  done();
}

/** Rows of name and hidden value. `read()` gives `[{ key, value }]`. */
function managePairsEditor(placeholder) {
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
