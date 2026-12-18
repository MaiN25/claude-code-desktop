'use strict';
/*
 * Sidebar archive and Tidy up. Archiving hides a chat from the list and
 * deletes nothing. Idle chats are offered for archiving only when you ask,
 * through the quiet "Tidy up N idle chats" link and its sheet, never a launch
 * pop-up. Archive and compress (markDone) also compresses the transcripts and
 * offers to remove the chat's worktree when nothing in it would be lost.
 */

/** A chat untouched for this long is offered for archiving. */
const STALE_DAYS = 7;
const STALE_MS = STALE_DAYS * Format.DAY_MS;

const isArchived = (session) => state.archived.has(sessionKey(session));

// Whether a chat is archived lives in the SDK's session flag, shared with the
// CLI; only the Tidy up decisions are kept in prefs.
const saveArchive = () => bridge.setPrefs({ archiveDecisions: state.archiveDecisions });

/**
 * Archive or unarchive through the SDK. `state.archived` changes first so the
 * list reacts at once, and is put back for any chat the SDK refused. Sending a
 * prompt in an archived chat unarchives it there too; the next listing carries
 * that flag and syncArchivedFromListing follows it.
 */
async function archiveKeys(keys, archived) {
  const failed = [];
  for (const key of keys) {
    if (archived) state.archived.add(key);
    else state.archived.delete(key);
  }
  await Promise.all(
    keys.map(async (key) => {
      const i = key.indexOf(':');
      const r = await bridge.archiveSession({ profileId: key.slice(0, i), sessionId: key.slice(i + 1), archived }).catch(() => null);
      if (!r || !r.ok) failed.push(key);
    }),
  );
  for (const key of failed) {
    if (archived) state.archived.delete(key);
    else state.archived.add(key);
  }
  return failed;
}

/** Follow the flag on each listed chat, so a chat archived or unarchived in the CLI shows up that way here. */
function syncArchivedFromListing() {
  state.archived = ArchiveSync.archivedFromListing(state.sessions, sessionKey, state.unarchivedLocally);
}

/** A message was sent in an archived chat: the SDK unarchives it, so move it out of Archived at once. */
function unarchiveLocally(key) {
  if (!state.archived.delete(key)) return;
  state.unarchivedLocally.set(key, Date.now());
  renderSessions();
}

/** Chats idle past the cutoff that the user has not already ruled on. */
function staleSessions() {
  const now = Date.now();
  return state.sessions
    .filter((session) => {
      const key = sessionKey(session);
      if (state.archived.has(key)) return false;
      if (state.pinned.has(key)) return false;
      if (key === chatKey()) return false;
      if (findView((v) => chatKey(v.saved) === key)) return false;
      if (now - session.lastModified < STALE_MS) return false;
      const decision = state.archiveDecisions[key];
      if (decision?.action === 'keep') return false;
      // "Remind me later" goes quiet for another full cutoff before asking again.
      if (decision?.action === 'snooze' && now - decision.at < STALE_MS) return false;
      return true;
    })
    .sort((a, b) => a.lastModified - b.lastModified);
}

async function setArchived(keys, archived) {
  const failed = await archiveKeys(keys, archived);
  renderSessions();
  if (failed.length) showBanner(`Could not ${archived ? 'archive' : 'unarchive'} ${failed.length} chat${failed.length === 1 ? '' : 's'}.`);
}

/** Chats Claude Desktop archived that this app has not yet followed. */
const desktopArchivedPending = () =>
  state.sessions.filter((s) => s.archivedInDesktop && !state.archived.has(sessionKey(s)) && !state.desktopArchiveSeen.has(sessionKey(s)));

/** The quiet sidebar link that replaces the launch pop-up. */
function renderTidyLink() {
  const link = el('tidy-link');
  if (!link) return;
  const n = staleSessions().length + desktopArchivedPending().length;
  link.hidden = !n;
  link.textContent = `Tidy up ${n} idle ${n === 1 ? 'chat' : 'chats'}`;
}

/* ------------------------------ Tidy up sheet ------------------------------ */

const TIDY_BUCKETS = [
  { label: 'Idle over a month', min: 30 },
  { label: 'Idle 2–4 weeks', min: 14 },
  { label: `Idle ${STALE_DAYS}–14 days`, min: STALE_DAYS },
];

/** Stale chats sorted into TIDY_BUCKETS by days idle: `[label, sessions]` per bucket. */
function staleByBucket(stale) {
  const now = Date.now();
  return TIDY_BUCKETS.map((bucket, i) => {
    const upper = i ? TIDY_BUCKETS[i - 1].min : Infinity;
    const sessions = stale.filter((s) => {
      const days = (now - s.lastModified) / Format.DAY_MS;
      return days >= bucket.min && days < upper;
    });
    return [bucket.label, sessions];
  });
}

/** A `<select>` of `[value, text]` pairs. */
function tidySelect(pairs) {
  const select = node('select', 'meta-select');
  for (const [v, t] of pairs) {
    const o = node('option');
    o.value = v;
    o.textContent = t;
    select.appendChild(o);
  }
  return select;
}

/** One chat in the sheet: title, what it is and where, and its choice. */
function tidyRow(session, pick) {
  const row = node('div', 'tidy-row');
  const title = node('span', 'wt-name');
  title.textContent = session.title;
  const meta = node('span', 'wt-meta');
  const wt = worktreeNameOf(session.cwd);
  meta.textContent = [relativeTime(session.lastModified), shortPath(session.cwd), session.fileSize ? bytes(session.fileSize) : '', wt ? `worktree ${wt}` : '']
    .filter(Boolean)
    .join(' · ');
  const text = node('div', 'tidy-text');
  text.append(title, meta);
  row.append(text, pick);
  return row;
}

/**
 * One section of the sheet: a heading with "Set all…", then a row per chat.
 * Each chat starts at `defaultAction` in `choice`; `onChange` runs after any pick.
 */
function renderTidySection(list, { label, sessions, defaultAction, choice, onChange }) {
  if (!sessions.length) return;
  const bar = node('div', 'tidy-section');
  const name = node('span', 'session-group');
  name.textContent = `${label} · ${sessions.length}`;
  const all = tidySelect([['', 'Set all…'], ['keep', 'Keep all'], ['archive', 'Archive all'], ['done', 'Archive and compress all']]);
  bar.append(name, all);
  list.appendChild(bar);
  const selects = [];
  for (const s of sessions) {
    const key = sessionKey(s);
    choice.set(key, defaultAction);
    const pick = tidySelect([['keep', 'Keep'], ['archive', 'Archive'], ['done', 'Archive and compress']]);
    pick.value = defaultAction;
    pick.addEventListener('change', () => {
      choice.set(key, pick.value);
      onChange();
    });
    selects.push([key, pick]);
    list.appendChild(tidyRow(s, pick));
  }
  all.addEventListener('change', () => {
    if (!all.value) return;
    for (const [key, pick] of selects) {
      pick.value = all.value;
      choice.set(key, all.value);
    }
    all.value = '';
    onChange();
  });
}

/** "Remind me later": quiet the link for these chats until another cutoff passes. */
async function snoozeTidy(stale, close) {
  const at = Date.now();
  for (const s of stale) state.archiveDecisions[sessionKey(s)] = { action: 'snooze', at };
  await saveArchive();
  close();
  renderTidyLink();
}

/** Apply the sheet's choices: remember Keep, archive, then compress the "done" ones. */
async function applyTidy(choice, close) {
  const at = Date.now();
  const done = [];
  const toArchive = [];
  for (const [key, v] of choice) {
    state.desktopArchiveSeen.add(key);
    if (v === 'keep') state.archiveDecisions[key] = { action: 'keep', at };
    if (v === 'archive' || v === 'done') toArchive.push(key);
    if (v === 'done') done.push(state.sessionsByKey.get(key));
  }
  await saveArchive();
  await archiveKeys(toArchive, true);
  bridge.setPrefs({ desktopArchiveSeen: [...state.desktopArchiveSeen] });
  close();
  renderSessions();
  const sessions = done.filter(Boolean);
  if (sessions.length) await markDone(sessions, { confirm: false });
}

/**
 * Review idle chats in one place, when you choose to: each can be kept,
 * archived (hidden, nothing deleted) or archived and compressed (compressed,
 * and its worktree offered for removal when that is safe). Nothing happens
 * until Apply.
 */
function openTidyUp() {
  const stale = staleSessions();
  const fromDesktop = desktopArchivedPending();
  const { sheet, sub, close } = openSheet({ title: 'Tidy up idle chats', className: 'worktrees-sheet' });
  sub.textContent = stale.length || fromDesktop.length
    ? 'Archive hides a chat (nothing deleted). Archive and compress also shrinks it to about a third and offers to remove its worktree when nothing in it would be lost. Pinned chats never show here.'
    : `No chat has been idle for ${STALE_DAYS} days. Nothing to tidy.`;

  const choice = new Map(); // key -> 'keep' | 'archive' | 'done'
  const apply = node('button', 'btn btn-accent btn-sm');
  const update = () => {
    const counts = { archive: 0, done: 0 };
    for (const v of choice.values()) if (v in counts) counts[v] += 1;
    apply.disabled = !counts.archive && !counts.done;
    apply.textContent = apply.disabled ? 'Apply' : `Apply · ${counts.archive} to archive, ${counts.done} to compress`;
  };

  const list = node('div', 'wt-list');
  const section = (label, sessions, defaultAction) =>
    renderTidySection(list, { label, sessions, defaultAction, choice, onChange: update });
  section('Archived in this app', fromDesktop, 'archive');
  for (const [label, sessions] of staleByBucket(stale)) section(label, sessions, 'keep');
  sheet.appendChild(list);
  update();

  const actions = node('div', 'pf-actions');
  const snooze = node('button', 'btn btn-ghost btn-sm');
  snooze.textContent = 'Remind me later';
  snooze.title = 'Hide the Tidy up link for these chats until another week passes';
  snooze.addEventListener('click', () => snoozeTidy(stale, close));
  apply.addEventListener('click', () => applyTidy(choice, close));
  actions.append(snooze, node('div', 'spacer'), apply);
  sheet.appendChild(actions);
}

/**
 * Archive and compress a chat: archive it, compress its transcripts, and offer to remove
 * the worktree it ran in when nothing there would be lost.
 */
async function markDone(sessions, { confirm = true } = {}) {
  await archiveKeys(sessions.map(sessionKey), true);
  renderSessions();
  await compressSessions(sessions, { confirm });
  const keys = new Set(sessions.map(sessionKey));
  if (!sessions.some((s) => worktreeNameOf(s.cwd))) return;
  const scan = await bridge.scanWorktrees();
  if (!scan.ok) return;
  const safe = scan.items.filter((i) => i.action !== 'keep' && i.chats.some((c) => keys.has(c.key)));
  const kept = scan.items.filter((i) => i.action === 'keep' && i.chats.some((c) => keys.has(c.key)));
  if (!safe.length) {
    if (kept.length) showBanner(`Kept ${plural(kept.length, 'worktree')}: ${kept[0].reasons.join(', ')}.`, null, { info: true });
    return;
  }
  const size = safe.reduce((n, i) => n + (i.size || 0), 0);
  const ok = await askConfirm(
    `Also remove ${plural(safe.length, 'worktree')}?`,
    `${safe.map((i) => i.branch || baseName(i.path)).join(', ')} (${bytes(size)}). Nothing uncommitted, every commit is on a remote, and no chat runs there. Removal is never forced.`,
    'Remove worktrees',
  );
  if (!ok) return;
  const r = await bridge.removeWorktrees({ items: safe.map(({ repo, path, branch }) => ({ repo, path, branch })) });
  const removed = r.ok ? r.results.filter((x) => x.ok).length : 0;
  if (r.ok && removed === safe.length) showResult(`Removed ${plural(removed, 'worktree')}.`);
  else showBanner(`Removed ${removed} of ${plural(safe.length, 'worktree')}.`, r.ok ? r.results.find((x) => !x.ok)?.error : r.error);
}
