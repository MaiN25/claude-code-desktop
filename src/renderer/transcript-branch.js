'use strict';
/*
 * Queued messages and the ways back into history: Edit, Rewind and Branch
 * from here under a message. Every one of them branches into a new chat, so
 * the original is never cut short. Split from transcript.js.
 */

/* ---------------------------- queued messages ---------------------------- */

/**
 * A message waiting for the current reply to end. Edit, rewind and branch do
 * not apply until it runs; the close button takes it back out of Claude Code's queue.
 */
function markQueued(bubble, uuid) {
  bubble.classList.add('queued');
  bubble.title = 'Waiting: Claude reads it at its next step, or after this reply';
  if (uuid) bubble.dataset.uuid = uuid;
  bubble.closest('.turn')?.classList.add('is-queued');
  // Its first state report can arrive before the send call has returned.
  const early = uuid && state.cmdStates[uuid];
  if (early) updateQueuedMessage(uuid, early);
}

/**
 * Follow a sent-while-working message through Claude Code's states. The close
 * button is offered only while it is really waiting: taken back any earlier or
 * later, it would run anyway.
 */
function updateQueuedMessage(uuid, cmdState) {
  state.cmdStates[uuid] = cmdState;
  const bubble = [...dom.messages.querySelectorAll('.bubble-user')].find((b) => b.dataset.uuid === uuid);
  if (!bubble) return;
  const turn = bubble.closest('.turn');
  if (cmdState === 'queued' && bubble.classList.contains('queued')) addQueuedCancel(bubble, uuid);
  if (cmdState === 'cancelled') {
    if (bubble.classList.contains('queued')) state.queuedCount = Math.max(0, state.queuedCount - 1);
    turn?.remove();
  }
  if (cmdState === 'started' && bubble.classList.contains('queued')) {
    state.queuedCount = Math.max(0, state.queuedCount - 1);
    bubble.classList.remove('queued');
    bubble.querySelector('.queued-cancel')?.remove();
    turn?.classList.remove('is-queued');
    if (state.lanes.get(MAIN_LANE)?.turnOpen) {
      // Read into the reply already under way, not a turn of its own.
      bubble.title = 'Claude read this while it was working';
      bubble.classList.add('read-mid-reply');
    } else {
      startTurnGroup(MAIN_LANE);
      setBusy(true);
    }
  }
}

function addQueuedCancel(bubble, uuid) {
  if (bubble.querySelector('.queued-cancel')) return;
  const turn = bubble.closest('.turn');
  const x = node('button', 'queued-cancel');
  x.appendChild(icon('close', { size: 12 }));
  x.title = 'Take this message back';
  x.setAttribute('aria-label', 'Take this queued message back');
  x.addEventListener('click', async (e) => {
    e.stopPropagation();
    x.disabled = true;
    const r = await bridge.cancelQueued({ conversationId: state.conversationId, uuid });
    if (r.ok && r.cancelled) {
      turn?.remove();
      state.queuedCount = Math.max(0, state.queuedCount - 1);
      return;
    }
    x.disabled = false;
    addNotice(`That message has already started, so it cannot be taken back. Stop the reply${stopKeys()} if you need to.`);
  });
  bubble.appendChild(x);
}

/** The next queued message has started (Claude Code without state reports). */
function unmarkQueued() {
  const bubble = dom.messages.querySelector('.bubble-user.queued');
  if (!bubble) return;
  bubble.classList.remove('queued');
  bubble.title = '';
  bubble.querySelector('.queued-cancel')?.remove();
  bubble.closest('.turn')?.classList.remove('is-queued');
}

/* ------------------------- branch, rewind and edit ------------------------- */

/**
 * Hover actions under a message. Every one of them branches: the original
 * chat is never cut short or rewritten, so nothing here loses history.
 */
function addMessageActions(turn, meta) {
  if (!turn || turn.querySelector(':scope > .msg-actions')) return;
  // Kept on the turn so a text selection inside it can find its branch point.
  turn.msgMeta = meta;
  const bar = node('div', `msg-actions ${meta.role}`);
  const action = (label, title, run) => {
    const b = node('button', 'msg-action');
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      run();
    });
    bar.appendChild(b);
  };
  if (meta.role === 'user') {
    action('Edit', 'Edit and resend as a branch; the original stays', () => editMessage(turn, meta));
    action('Rewind', 'Go back to before this message, optionally restoring files', () => rewindTo(meta));
  }
  action('Branch from here', meta.role === 'user' ? 'New chat with the history before this message' : 'New chat with the history up to here', () =>
    forkFrom(meta),
  );
  turn.appendChild(bar);
}

/** Ids for a message, looking them up in the transcript when it arrived live. */
async function resolveMeta(meta) {
  if (meta.uuid && (meta.role !== 'user' || meta.parentUuid !== undefined)) return meta;
  if (!state.activeSessionId) return null;
  const r = await bridge.locateMessage({ profileId: currentProfileId(), sessionId: state.activeSessionId, role: meta.role, text: meta.text });
  return r.ok && r.found ? { ...meta, ...r.found } : null;
}

/**
 * Make the branch and open it. It inherits this chat's model, effort and
 * connectors: the same request prefix is what lets the prompt cache serve
 * the shared history instead of paying to write it again.
 */
async function branchAt(upTo, leg, suffix, named = '') {
  const profileId = currentProfileId();
  const parentKey = sessionKey(profileId, state.activeSessionId);
  const title = named || `${currentTitle()} (${suffix})`;
  const r = await bridge.forkSession({ profileId, sessionId: leg || state.activeSessionId, upTo, title });
  if (!r.ok) {
    showBanner(r.error, r.remedy);
    return null;
  }
  const childKey = sessionKey(profileId, r.sessionId);
  state.forks[childKey] = parentKey;
  const off = offSet();
  if (off.size) state.mcpOff[childKey] = [...off];
  state.chatModels[childKey] = { ...state.chatModels[choiceKey()], model: state.chosenModel, effort: state.effort };
  bridge.setPrefs({ forks: state.forks, mcpOff: state.mcpOff, chatModels: state.chatModels });
  const cwd = state.cwd;
  state.sidebarSig = '';
  await refreshSessions();
  const session = state.sessionsByKey.get(childKey) || { profileId, sessionId: r.sessionId, cwd, title, lastModified: Date.now() };
  await openSession(session);
  return session;
}

/** Branch at a message; true once the new chat is open. `title` names it instead of "<title> (branch)". */
async function forkFrom(meta, { title = '' } = {}) {
  const m = await resolveMeta(meta);
  if (!m) {
    showBanner('Could not find that message in the saved chat yet.', 'Wait for the reply to finish, then try again.');
    return false;
  }
  // Branching at your message means "before it": the branch ends with the reply you answered.
  const upTo = m.role === 'user' ? m.parentUuid : m.uuid;
  if (m.role === 'user' && !upTo) {
    await newChat({ keepFolder: true, notice: 'That was the first message, so the branch starts empty.' });
    return true;
  }
  return !!(await branchAt(upTo, m.leg, 'fork', title));
}

/**
 * Why the message in `turn` cannot be forked from right now, or '' when it
 * can. The same branch point as Branch from here under the message.
 */
function forkBlockedReason(turn) {
  if (!turn) return 'Select text inside a single message';
  if (!state.activeSessionId) return 'This chat has no saved session yet: send a message first';
  if (turn.classList.contains('is-queued')) return 'This message is still waiting in the queue';
  if (turn.msgMeta) return '';
  const stream = state.lanes.get(MAIN_LANE)?.stream;
  if (stream && stream.target.closest('.turn') === turn) return 'This reply is still streaming: wait for it to finish';
  if (turn.closest('.card')) return 'Only messages in the main chat can be branched';
  return 'This part of the message cannot be a branch point';
}

function editMessage(turn, meta) {
  if (state.busy) return showBanner('Wait for the reply to finish before editing.', `Or stop it${stopKeys() || ' with the Stop button'}.`);
  const bubble = turn.querySelector('.bubble-user');
  if (!bubble || turn.querySelector('.edit-box')) return;
  const box = node('div', 'edit-box');
  const area = node('textarea', 'input');
  area.value = meta.text;
  area.rows = Math.min(10, Math.max(2, meta.text.split('\n').length));
  const actions = node('div', 'edit-actions');
  const cancel = node('button', 'btn btn-ghost btn-sm');
  cancel.textContent = 'Discard edit';
  const save = node('button', 'btn btn-accent btn-sm');
  save.textContent = 'Send as branch';
  actions.append(cancel, save);
  box.append(area, actions);
  bubble.hidden = true;
  turn.insertBefore(box, bubble.nextSibling);
  area.focus();
  const done = () => {
    box.remove();
    bubble.hidden = false;
  };
  cancel.addEventListener('click', done);
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') done();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save.click();
  });
  save.addEventListener('click', async () => {
    const text = area.value.trim();
    if (!text) return;
    save.disabled = true;
    const m = await resolveMeta(meta);
    if (!m) {
      save.disabled = false;
      return showBanner('Could not find that message in the saved chat yet.');
    }
    done();
    if (m.parentUuid) {
      if (!(await branchAt(m.parentUuid, m.leg, 'edited'))) return;
    } else {
      await newChat({ keepFolder: true });
    }
    dom.input.value = text;
    resizeInput();
    send();
  });
}

/**
 * Rewind to before one of your messages: a branch that ends just before it,
 * with your words back in the box. Optionally files go back too, to how they
 * were when you sent it (from the checkpoints taken before each edit).
 */
async function rewindTo(meta) {
  if (state.busy) return showBanner(`Wait for the reply to finish, or stop it${stopKeys()}, before rewinding.`);
  const m = await resolveMeta(meta);
  if (!m) return showBanner('Could not find that message in the saved chat yet.');
  let preview = null;
  if (state.conversationId || (await ensureConversation())) {
    const r = await bridge.rewindFiles({ conversationId: state.conversationId, userMessageId: m.uuid, dryRun: true });
    if (r.ok && r.canRewind) preview = r;
  }
  const files = preview?.filesChanged?.length || 0;
  const choice = await openDialog({
    title: 'Rewind to before this message?',
    body: files
      ? `A new branch starts just before it, with your message back in the box. Files can also go back: ${plural(files, 'file')} changed since (+${preview.insertions || 0} −${preview.deletions || 0}).`
      : 'A new branch starts just before it, with your message back in the box. No file changes since then can be restored (none were made, or this chat started before checkpoints were on).',
    okLabel: 'Rewind chat',
    extraLabel: files ? 'Rewind chat and files' : null,
  });
  if (!choice) return;
  if (choice.action === 'extra') {
    const r = await bridge.rewindFiles({ conversationId: state.conversationId, userMessageId: m.uuid });
    if (!r.ok || !r.canRewind) return showBanner(`Files were not restored: ${r.error || 'no checkpoint for that message'}.`);
    addNotice(`Restored ${r.filesChanged?.length || 0} file(s) to how they were at that message.`);
  }
  if (m.parentUuid) {
    if (!(await branchAt(m.parentUuid, m.leg, 'rewound'))) return;
  } else {
    await newChat({ keepFolder: true });
  }
  dom.input.value = m.text;
  resizeInput();
  saveDraft(m.text);
  dom.input.focus();
}
