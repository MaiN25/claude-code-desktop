'use strict';
/*
 * The Connectors and plugins sheet: add and remove connectors (MCP servers) for good, and
 * install, uninstall, enable and disable plugins and marketplaces, without a
 * terminal. Main runs Claude Code's own subcommands for every change
 * (mcp-servers.js and plugins.js, through config-cli.js), then brings running chats up to date.
 *
 * This file is the sheet itself: the provider picker, the two tabs, the status line and the
 * `ctx` object the tabs share. The tabs are `manage-servers.js` (Connectors) and
 * `manage-plugins.js` (Plugins and marketplaces).
 *
 * Secrets typed here (env values, headers) go to main once and are never
 * read back: the list shows only their names.
 */

let manageView = null;

const MANAGE_SCOPE_LINE = 'User: every folder. Local: only this folder, just for you. Project: this folder\'s .mcp.json, shared with the repo.';

/** True when the provider loads its connectors or plugins live from ~/.claude. */
const manageIsLive = (t) => Boolean(t && (t.live.mcp || t.live.plugins));

/** The provider the sheet opens on: the asked-for one, else the open chat's if it has its own setup, else ~/.claude. */
function initialManageTarget(targets, targetId) {
  const asked = targets.find((t) => t.id === targetId);
  if (asked) return asked;
  const chats = targets.find((t) => t.id === currentProfileId());
  return chats && !chats.isDefault && !manageIsLive(chats) ? chats : targets[0];
}

/** The provider dropdown. */
function manageTargetPicker(targets) {
  const pick = node('select', 'input');
  for (const t of targets) {
    const o = node('option');
    o.value = t.id;
    o.textContent = t.isDefault && t.id !== '~' ? `${t.label} (uses ~/.claude)` : t.label;
    pick.appendChild(o);
  }
  return pick;
}

/** The Connectors / Plugins buttons; `onPick(id)` runs on a click. */
function manageTabBar(onPick) {
  const tabs = node('div', 'segmented');
  const tabBtn = (id, label) => {
    const b = node('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => onPick(id));
    b.dataset.tab = id;
    return b;
  };
  tabs.append(tabBtn('servers', 'Connectors'), tabBtn('plugins', 'Plugins'));
  return tabs;
}

/** The line under the picker: where the provider's setup lives and which folder local scope uses. */
function manageNoteText(target, cwd) {
  const bits = [];
  if (target.isDefault && target.id !== '~') bits.push(`${target.label} uses ~/.claude, so this is your own setup.`);
  if (manageIsLive(target)) {
    const parts = [target.live.mcp && 'connectors', target.live.plugins && 'plugins'].filter(Boolean).join(' and ');
    bits.push(`${target.label} loads ${parts} live from ~/.claude: manage those there. What you add here applies to this provider only.`);
  }
  if (cwd) bits.push(`Folder for local and project scope: ${tilde(cwd)}.`);
  return bits.join(' ');
}

/** Say how a change went (`result` from main), with notes from chats that could not take it. */
function manageReport(say, result, done) {
  if (!result.ok) return say(result.remedy ? `${result.error} ${result.remedy}` : result.error, true);
  const bits = [done];
  if (result.refreshed) bits.push(`Updated ${plural(result.refreshed, 'open chat')}.`);
  for (const n of result.notes || []) bits.push(n);
  say(bits.join(' '));
  refreshConnectors();
}

/** Open the sheet, on `targetId` or the open chat's provider. */
async function openManageConfig(targetId) {
  const data = await bridge.configTargets();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  manageView?.remove();
  const { backdrop, sheet, sub } = openSheet({ title: 'Connectors and plugins', className: 'manage-sheet', onClose: () => (manageView = null) });
  manageView = backdrop;
  const cwd = state.cwd || '';
  const targets = data.targets;
  let tab = 'servers';

  sub.textContent = 'Changes are made by Claude Code itself and kept in its config. Chats that are open pick them up where they can.';

  const top = node('div', 'manage-top');
  const pick = manageTargetPicker(targets);
  const tabs = manageTabBar((id) => {
    tab = id;
    draw();
  });
  top.append(pick, tabs);
  const note = node('div', 'manage-note small');
  const body = node('div', 'manage-body');
  const status = node('div', 'manage-status small');
  sheet.append(top, note, body, status);

  const say = (text, error = false) => {
    status.textContent = text || '';
    status.classList.toggle('error', Boolean(error));
  };
  // What the tabs share. `target` changes when the picker does.
  const ctx = {
    body,
    status,
    target: initialManageTarget(targets, targetId),
    say,
    ask: (payload) => ({ profileId: ctx.target.id, cwd, ...payload }),
    /** Say how a change went, with notes from chats that could not take it. */
    report: (result, done) => manageReport(say, result, done),
  };
  pick.value = ctx.target.id;
  pick.addEventListener('change', () => {
    ctx.target = targets.find((t) => t.id === pick.value) || targets[0];
    draw();
  });

  function drawNote() {
    note.textContent = manageNoteText(ctx.target, cwd);
    if (!manageIsLive(ctx.target)) return;
    const go = node('button', 'link-btn');
    go.textContent = 'Manage ~/.claude';
    go.addEventListener('click', () => {
      ctx.target = targets[0];
      pick.value = ctx.target.id;
      draw();
    });
    note.append(' ', go);
  }

  function draw() {
    for (const b of tabs.children) b.classList.toggle('active', b.dataset.tab === tab);
    drawNote();
    say('');
    body.innerHTML = '';
    if (tab === 'servers') drawManageServers(ctx);
    else drawManagePlugins(ctx);
  }

  draw();
}
