'use strict';
/* Archive and worktree dialogs: compressing finished chats and restoring them, and cleaning up worktrees chats
 * left behind. Split from chat.js. Compressing skips chats still working, so no transcript
 * a CLI is writing to is gzipped. */

/* ---------------------------- compressed archive ---------------------------- */

async function refreshCompressed() {
  const r = await bridge.listCompressed();
  state.compressed = r.ok ? r.items : [];
}

/**
 * Keys of chats whose Claude Code process is mid-turn (or running background
 * subagents) and so still writing to its transcript: parked ones and the one
 * on screen.
 */
function workingSessionKeys() {
  const keys = new Set();
  for (const view of state.views.values()) {
    const running = view.status === 'working' || view.status === 'needs-you' || view.saved.busy || view.saved.bgTasks?.length;
    if (running && view.saved.activeSessionId) keys.add(sessionKey(currentProfileId(view.saved), view.saved.activeSessionId));
  }
  if (state.conversationId && state.activeSessionId && (state.busy || state.bgTasks?.length)) {
    keys.add(sessionKey(currentProfileId(state), state.activeSessionId));
  }
  return keys;
}

/**
 * Compress chats you are done with: their transcripts shrink to about a third
 * and they leave Claude Code's and Claude Desktop's lists until restored.
 */
async function compressSessions(list, { confirm = true } = {}) {
  // A working chat's CLI keeps writing to the transcript being gzipped: leave it
  // archived but uncompressed, and never stop it.
  const working = workingSessionKeys();
  const skipped = list.filter((s) => working.has(sessionKey(s.profileId, s.sessionId)));
  const skipNote = skipped.length
    ? `Not compressed, still working: ${skipped.map((s) => `"${s.title}"`).join(', ')}. Compress ${skipped.length === 1 ? 'it' : 'them'} once ${skipped.length === 1 ? 'it finishes' : 'they finish'}.`
    : '';
  const items = list.filter((s) => !skipped.includes(s) && !(state.activeSessionId === s.sessionId && state.conversationId));
  if (!items.length) return showBanner('Nothing to compress.', skipNote || (list.length ? 'Close the open chat first.' : 'Archive some chats first.'));
  const size = items.reduce((n, s) => n + (s.fileSize || 0), 0);
  const ok = !confirm || await askConfirm(
    `Compress ${plural(items.length, 'chat')}?`,
    `Their transcripts${size ? ` (about ${bytes(size)})` : ''} are gzipped in place to roughly a third. They disappear from Claude Code and Claude Desktop until you restore them from Archived → Compressed. Each file is checked before its original is removed.`,
    'Compress',
  );
  if (!ok) return;
  // A kept idle chat's CLI would write on to the transcript being gzipped: close it first.
  const chosen = new Set(items.map((s) => sessionKey(s.profileId, s.sessionId)));
  for (const view of [...state.views.values()]) {
    if (view.status === 'idle' && chosen.has(sessionKey(currentProfileId(view.saved), view.saved.activeSessionId))) dropIdleView(view);
  }
  showBanner(`Compressing ${plural(items.length, 'chat')}…`, null, { info: true });
  const r = await bridge.compressChats({
    items: items.map((s) => ({ profileId: s.profileId, sessionId: s.sessionId, title: s.title, cwd: s.cwd, lastModified: s.lastModified })),
  });
  state.compressed = r.items || [];
  const done = r.results.filter((x) => x.ok);
  const failed = r.results.filter((x) => !x.ok);
  const saved = done.reduce((n, x) => n + (x.before - x.after), 0);
  const summary = `Compressed ${plural(done.length, 'chat')}, freeing ${bytes(saved)}.`;
  if (failed.length) showBanner(summary, [`${failed.length} not compressed: ${failed[0].error}`, skipNote].filter(Boolean).join(' '));
  else showResult(summary, [skipNote, 'Find them under Archived → Compressed.'].filter(Boolean).join(' '));
  state.sidebarSig = '';
  refreshSessions();
}

async function restoreCompressed(item) {
  showBanner(`Restoring "${item.title}"…`, null, { info: true });
  const r = await bridge.restoreChat({ key: item.key });
  if (!r.ok) return showBanner(r.error, r.remedy);
  clearBanner();
  state.compressed = r.items || [];
  state.sidebarSig = '';
  await refreshSessions();
  const session = state.sessionsByKey.get(item.key);
  if (session) openSession(session);
}

function renderCompressed() {
  if (!state.compressed.length) return;
  const saved = state.compressed.reduce((n, c) => n + (c.before - c.after), 0);
  sectionHeader(`Compressed · ${bytes(saved)} saved`);
  for (const item of [...state.compressed].sort((a, b) => b.lastModified - a.lastModified)) {
    const row = node('button', 'compressed-row');
    const title = node('span', 'bg-title');
    title.textContent = item.title;
    const meta = node('span', 'bg-status');
    meta.textContent = `${bytes(item.after)} · was ${bytes(item.before)} · click to restore`;
    row.append(title, meta);
    row.title = `${item.title}\n${tilde(item.cwd || '')}`;
    row.addEventListener('click', () => restoreCompressed(item));
    dom.sessionList.appendChild(row);
  }
}

/* --------------------------------- worktrees --------------------------------- */

/**
 * Worktrees chats left behind, grouped by repo. Safe ones (nothing uncommitted,
 * nothing unpushed, no chat running in them) are ticked; the rest say why not
 * and can be ticked by hand to override, except one a chat is running in or
 * that is locked. Removing a worktree archives the chats that ran in it.
 */
async function openWorktrees() {
  const { sheet, sub, close } = openSheet({ title: 'Clean up worktrees', className: 'worktrees-sheet' });
  sub.textContent = 'Scanning the folders your chats used…';

  const data = await bridge.scanWorktrees();
  if (!data.ok) return (sub.textContent = data.error);
  const removable = data.items.filter((i) => i.action !== 'keep');
  sub.textContent = data.items.length
    ? `${plural(data.items.length, 'worktree')} in ${plural(data.repos, 'folder')}. ${removable.length} can go safely, freeing about ${bytes(data.removableBytes)}. Clean ones with every commit on a remote are ticked; tick any other to remove it anyway.`
    : 'No worktrees besides your main checkouts. Nothing to clean.';

  const picked = new Set(removable);
  const bar = worktreeRemoveBar(picked, sub, close);
  sheet.append(worktreeSheetList(data.items, picked, bar.update), bar.actions);
}

/** The worktrees under a label per repo, removable ones first; ticking one adds it to `picked`. */
function worktreeSheetList(items, picked, onChange) {
  const list = node('div', 'wt-list');
  const byRepo = new Map();
  for (const item of items) {
    if (!byRepo.has(item.repo)) byRepo.set(item.repo, []);
    byRepo.get(item.repo).push(item);
  }
  for (const [repo, repoItems] of byRepo) {
    const label = node('div', 'session-group');
    label.textContent = tilde(repo);
    list.appendChild(label);
    for (const item of repoItems.sort((a, b) => (a.action === 'keep') - (b.action === 'keep') || (b.size || 0) - (a.size || 0))) {
      list.appendChild(worktreeSheetRow(item, picked, onChange));
    }
  }
  return list;
}

function worktreeSheetRow(item, picked, onChange) {
  const row = node('label', `wt-row ${item.blocked ? 'blocked' : item.action}`);
  const box = node('input');
  box.type = 'checkbox';
  box.checked = picked.has(item);
  box.disabled = Boolean(item.blocked);
  box.addEventListener('change', () => {
    if (box.checked) picked.add(item);
    else picked.delete(item);
    onChange();
  });
  const name = node('span', 'wt-name');
  name.textContent = worktreeNameOf(item.path) || tilde(item.path);
  const meta = node('span', 'wt-meta');
  const bits = [item.branch || (item.detached ? 'detached' : ''), item.size ? bytes(item.size) : '', item.action === 'prune' ? 'folder already gone' : ''];
  if (item.chats.length) bits.push(`${plural(item.chats.length, 'chat')}: ${item.chats[0].title}`);
  meta.textContent = bits.filter(Boolean).join(' · ');
  const why = node('span', 'wt-why');
  why.textContent = item.reasons.join(', ');
  row.append(box, name, meta, why);
  return row;
}

/** The sheet's bottom bar: delete-branches box and the Remove button, which `update` keeps in step with `picked`. */
function worktreeRemoveBar(picked, sub, close) {
  const actions = node('div', 'pf-actions');
  const branches = node('label', 'wt-branches');
  const bbox = node('input');
  bbox.type = 'checkbox';
  branches.append(bbox, document.createTextNode(' Also delete their branches when merged'));
  const spacer = node('div', 'spacer');
  const go = node('button', 'btn btn-accent btn-sm');
  const update = () => {
    const n = picked.size;
    const size = [...picked].reduce((t, i) => t + (i.size || 0), 0);
    go.textContent = n ? `Remove ${n} (${bytes(size)})` : 'Remove';
    go.disabled = !n;
  };
  update();
  go.addEventListener('click', async () => {
    const items = [...picked];
    const risky = items.filter((i) => i.action === 'keep');
    const ok = await askConfirm(
      `Remove ${plural(items.length, 'worktree')}?`,
      risky.length
        ? `${risky.map((i) => `${worktreeNameOf(i.path) || tilde(i.path)} (${i.reasons.join(', ')})`).join('; ')}. Uncommitted changes there are lost for good. Commits not on a remote stay on their branch, which is kept unless it is merged. Their chats are archived.`
        : 'Their folders are deleted with `git worktree remove` (never forced). Each is re-checked for unpushed commits first. Their chats are archived; history is not touched.',
      'Remove worktrees',
    );
    if (!ok) return;
    go.disabled = true;
    go.textContent = 'Removing…';
    const r = await bridge.removeWorktrees({
      items: items.map(({ repo, path, branch, action }) => ({ repo, path, branch, force: action === 'keep' })),
      deleteBranches: bbox.checked,
    });
    if (!r.ok) return (sub.textContent = r.error);
    const removed = new Set(r.results.filter((x) => x.ok).map((x) => x.path));
    const done = removed.size;
    const failed = r.results.filter((x) => !x.ok);
    const chatKeys = items.filter((i) => removed.has(i.path)).flatMap((i) => i.chats.map((c) => c.key));
    if (chatKeys.length) {
      await archiveKeys([...new Set(chatKeys)], true);
      renderSessions();
    }
    close();
    const summary = `Removed ${plural(done, 'worktree')}.`;
    if (failed.length) showBanner(summary, `${failed.length} kept: ${failed[0].error}`);
    else showResult(summary, 'Their chats are archived with their history; restoring one runs from the nearest folder that still exists.');
  });
  actions.append(branches, spacer, go);
  return { actions, update };
}
