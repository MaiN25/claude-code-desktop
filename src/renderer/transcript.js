'use strict';
/* Transcript: messages, tool cards, diffs, fork/rewind/edit, subsessions, turn folding. */

/* --------------------------- chat rendering --------------------------- */

// A very long bubble is a wall to scroll past rather than something to read,
// so it is clamped with a way back in. Measured against this history: the body
// of a typical typed message is well under this, while a compaction summary
// alone rendered 7727px tall.
const BUBBLE_CLAMP_CHARS = 1200;

const lineCount = (text) => plural(text.split('\n').length, 'line');

/** A plain bubble, clamped with a Show more toggle when it is very long. */
function userBubble(text) {
  const bubble = node('div', 'bubble-user');
  bubble.textContent = text;
  if (text.length <= BUBBLE_CLAMP_CHARS) return bubble;

  const wrap = node('div', 'clamp');
  bubble.classList.add('clamped');
  const more = node('button', 'clamp-toggle');
  more.textContent = `Show more · ${lineCount(text)}`;
  more.addEventListener('click', () => {
    const open = bubble.classList.toggle('clamped');
    more.textContent = open ? `Show more · ${lineCount(text)}` : 'Show less';
  });
  wrap.append(bubble, more);
  return wrap;
}

/** A collapsed card holding text that is quoted rather than written. */
function quotedCard(name, text) {
  const card = makeCard(name, lineCount(text), { collapsed: true });
  const pre = node('pre', 'quoted');
  pre.textContent = text;
  card.body.appendChild(pre);
  return card.root;
}

/**
 * One stored user message. `parts` labels what the CLI wrapped in there —
 * pasted text, a peer session's message, a `!` command and its output, a slash
 * command, a compaction summary — so each can be collapsed on its own instead
 * of running together into one unreadable block.
 */
function addUserMessage(text, laneKey, parts = null, meta = {}) {
  sealSteps(laneKey);
  const main = (laneKey || MAIN_LANE) === MAIN_LANE;
  if (!parts || !parts.length) {
    const turn = appendTurn(laneKey, userBubble(text));
    if (main) addMessageActions(turn, { role: 'user', text, ...meta });
    return;
  }
  let first = true;
  for (const part of parts) {
    if (part.kind === 'text') {
      const turn = appendTurn(laneKey, userBubble(part.text));
      if (main && first) addMessageActions(turn, { role: 'user', text, ...meta });
      first = false;
    }
    else if (part.kind === 'paste') appendTurn(laneKey, quotedCard('Pasted text', part.text));
    else if (part.kind === 'peer') appendTurn(laneKey, quotedCard('From another session', part.text));
    else if (part.kind === 'compact') appendTurn(laneKey, quotedCard('Earlier conversation, compacted', part.text));
    else if (part.kind === 'command') {
      const line = node('div', 'cmd-line');
      line.textContent = part.text;
      appendTurn(laneKey, line);
    } else if (part.kind === 'bash') {
      const line = node('div', 'cmd-line');
      line.textContent = `! ${part.text}`;
      appendTurn(laneKey, line);
      if (part.output) appendTurn(laneKey, quotedCard('Output', part.output));
    }
  }
}

function sealStream(laneKey) {
  const lane = laneFor(laneKey);
  if (!lane.stream) return;
  lane.stream.caret?.remove();
  lane.stream = null;
}

/** Collapsible card shell shared by tool calls, thinking blocks and subsessions. */
function makeCard(name, subtitle, { collapsed = true, status = '' } = {}) {
  const root = node('div', 'card');
  const head = node('button', 'card-head');
  const icon = node('span', 'card-icon', collapsed ? '▸' : '▾');
  const title = node('span', 'card-name');
  title.textContent = name;
  const sub = node('span', 'card-sub');
  sub.textContent = subtitle || '';
  const statusEl = node('span', 'card-status');
  statusEl.textContent = status;

  head.append(icon, title, sub, statusEl);
  const body = node('div', 'card-body');
  body.hidden = collapsed;

  const card = { root, head, body, statusEl, sub, icon, onExpand: null };
  head.addEventListener('click', async () => {
    body.hidden = !body.hidden;
    icon.textContent = body.hidden ? '▸' : '▾';
    if (!body.hidden) {
      if (card.onExpand) await card.onExpand();
      autoScroll();
    }
  });

  root.append(head, body);
  return card;
}

/**
 * A run of tool calls between two things Claude said, folded into one line.
 *
 * A long chat is mostly steps — 59 Bash calls and 59 thinking blocks in one
 * here — and as a card each they bury the conversation. Grouped, the run reads
 * as "Read phase-03.md, ran 2 commands, called 3 tools" and opens on a click.
 */
function stepsFor(laneKey) {
  const lane = laneFor(laneKey);
  if (lane.steps) return lane.steps;

  const root = node('div', 'steps');
  const head = node('button', 'steps-head');
  const summary = node('span', 'steps-summary');
  const caret = node('span', 'steps-caret');
  caret.innerHTML = CARET_SVG;
  head.append(summary, caret);
  const body = node('div', 'steps-body');
  root.append(head, body);

  const steps = { root, head, body, summary, items: [] };
  const setOpen = (open) => {
    root.classList.toggle('open', open);
    body.hidden = !open;
  };
  // Replayed history arrives folded; a live run stays open so it can be
  // watched, and folds itself once Claude starts talking again.
  setOpen(!state.replaying);
  head.addEventListener('click', () => {
    setOpen(body.hidden);
    if (!body.hidden) autoScroll();
  });
  steps.setOpen = setOpen;

  lane.steps = steps;
  appendTurn(laneKey, root);
  return steps;
}

/** Put a step's card inside the open group, and restate the group's line. */
function addStep(laneKey, cardRoot, name, input) {
  const steps = stepsFor(laneKey);
  steps.body.appendChild(cardRoot);
  steps.items.push({ name, input });
  const lane = laneFor(laneKey);
  if (lane.turnOpen) {
    lane.turnItems.push({ name, input });
    if (lane.key === MAIN_LANE) updateOutline(lane, name, input);
  }
  steps.summary.textContent = summarizeSteps(steps.items);
  return steps;
}

/**
 * The turn's outline, pinned under your message: Claude's plan with its
 * progress when it makes one with its to-do tools, else what it has done so
 * far, a line per run of steps. It stays in view after the turn folds, so
 * what was done is readable without opening the details.
 */
function updateOutline(lane, name, input) {
  const plan = applyPlanTool(lane.turnPlan, name, input);
  if (plan) lane.turnPlan = plan;
  const steps = lane.turnItems.filter((i) => i.name !== 'Thinking');
  if (!lane.outline && !(lane.turnPlan?.length) && steps.length < 2) return;
  if (!lane.outline) {
    const row = node('div', 'turn turn-outline-row');
    const box = node('div', 'turn-outline live');
    row.appendChild(box);
    if (lane.turnAnchor) lane.turnAnchor.after(row);
    else lane.container.prepend(row);
    lane.outline = box;
  }
  renderOutline(lane);
}

function renderOutline(lane) {
  const box = lane.outline;
  if (!box) return;
  box.innerHTML = '';
  const title = node('div', 'outline-title');
  const list = node('ul', 'outline-list');
  if (lane.turnPlan?.length) {
    const done = lane.turnPlan.filter((t) => t.status === 'completed').length;
    title.textContent = `Plan · ${done} of ${lane.turnPlan.length} done`;
    for (const t of lane.turnPlan) {
      const li = node('li', `plan-item ${t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'doing' : ''}`);
      li.textContent = t.text;
      list.appendChild(li);
    }
  } else {
    const lines = outlineSteps(lane.turnItems);
    title.textContent = lane.turnOpen ? 'Working on it' : 'What Claude did';
    lines.forEach((line, i) => {
      const li = node('li', `step-line${lane.turnOpen && i === lines.length - 1 ? ' current' : ''}`);
      li.textContent = line;
      list.appendChild(li);
    });
  }
  box.append(title, list);
}

/** Close the open group: the next thing said starts a new run. */
function sealSteps(laneKey) {
  const lane = state.lanes.get(laneKey);
  if (!lane?.steps) return;
  const steps = lane.steps;
  lane.steps = null;
  // A run of one is just that step. Wrapping it in a group head traded what
  // the card says ("Ran cd /tmp/fixflags && node --test …") for the bucket
  // phrase ("Ran a command"), so the fold cost detail instead of saving room.
  if (steps.items.length === 1) {
    const only = steps.body.firstElementChild;
    if (only) steps.root.replaceWith(only);
    else steps.root.remove();
    return;
  }
  if (!state.replaying) steps.setOpen(false);
}

/** A folded Thinking card among the steps; returns the `<pre>` its text goes in. */
function addThinkingCard(laneKey, text = '') {
  const card = makeCard('Thinking', '', { collapsed: true });
  const pre = node('pre');
  pre.textContent = text;
  card.body.appendChild(pre);
  addStep(laneKey, card.root, 'Thinking', null);
  return pre;
}

/** Ensure a live assistant bubble exists in this lane. */
function ensureStream(laneKey, kind = 'text') {
  const lane = laneFor(laneKey);
  if (lane.stream && lane.stream.kind === kind) return lane.stream;
  sealStream(laneKey);

  if (kind === 'thinking') {
    lane.stream = { kind, raw: '', target: addThinkingCard(laneKey), markdown: false, caret: null };
  } else {
    sealSteps(laneKey);
    const bubble = node('div', 'bubble-assistant md');
    const sealed = node('div', 'md-sealed');
    const tail = node('div', 'md-tail');
    const caret = node('span', 'caret');
    bubble.append(sealed, tail, caret);
    lane.stream = { kind, raw: '', target: bubble, markdown: true, caret, sealed, tail, sealedLen: 0 };
    appendTurn(laneKey, bubble);
  }
  return lane.stream;
}

/**
 * Where the finished part of a streaming reply ends: the last blank line that
 * is not inside an open code fence. Everything before it will not change.
 */
function stableSplit(raw, from) {
  let at = raw.lastIndexOf('\n\n');
  while (at > from) {
    const fences = (raw.slice(0, at).match(/```/g) || []).length;
    if (fences % 2 === 0) return at;
    at = raw.lastIndexOf('\n\n', at - 1);
  }
  return -1;
}

/**
 * Streaming paints only what changed. Finished paragraphs are rendered once and
 * kept; only the paragraph still being written is re-rendered each frame. The
 * old way re-parsed the whole reply every frame, which grew with its length and
 * wiped any text selection mid-stream.
 */
function paintStream(laneKey) {
  const s = laneFor(laneKey).stream;
  if (!s) return;
  if (s.markdown) {
    const split = stableSplit(s.raw, s.sealedLen);
    if (split > s.sealedLen) {
      s.sealed.insertAdjacentHTML('beforeend', renderMarkdown(s.raw.slice(s.sealedLen, split)));
      s.sealedLen = split;
    }
    s.tail.innerHTML = renderMarkdown(s.raw.slice(s.sealedLen));
  } else {
    s.target.textContent = s.raw;
  }
  autoScroll();
}

function addDelta(laneKey, channel, text) {
  const s = ensureStream(laneKey, channel === 'thinking' ? 'thinking' : 'text');
  s.raw += text;
  if (!s.scheduled) {
    s.scheduled = true;
    requestAnimationFrame(() => {
      s.scheduled = false;
      paintStream(laneKey);
    });
  }
}

/** Final text for a block: replaces whatever streamed, then seals the bubble. */
function addAssistantText(text, laneKey, kind = 'text', meta = {}) {
  const lane = laneFor(laneKey);
  const main = lane.key === MAIN_LANE && kind === 'text';
  if (lane.stream && lane.stream.kind === kind) {
    const s = lane.stream;
    if (main) addMessageActions(s.target.closest('.turn'), { role: 'assistant', text, ...meta });
    s.raw = text;
    // One full render at the end, so lists and tables split by the streaming
    // pieces come out as the single blocks they are.
    if (s.markdown) s.target.innerHTML = renderMarkdown(text);
    else s.target.textContent = text;
    sealStream(laneKey);
    autoScroll();
    return;
  }
  sealStream(laneKey);
  if (kind === 'thinking') {
    addThinkingCard(laneKey, text);
  } else {
    sealSteps(laneKey);
    const bubble = node('div', 'bubble-assistant md', renderMarkdown(text));
    const turn = appendTurn(laneKey, bubble);
    if (main) addMessageActions(turn, { role: 'assistant', text, ...meta });
  }
}

/* ------------------------- fork, rewind and edit ------------------------- */

/**
 * A message waiting for the current reply to end. Edit, rewind and fork do
 * not apply until it runs; × takes it back out of Claude Code's queue.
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
 * Follow a sent-while-working message through Claude Code's states. The ×
 * is offered only while it is really waiting: taken back any earlier or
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
  x.textContent = '×';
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

/**
 * Hover actions under a message. Every one of them branches: the original
 * chat is never cut short or rewritten, so nothing here loses history.
 */
function addMessageActions(turn, meta) {
  if (!turn || turn.querySelector(':scope > .msg-actions')) return;
  // Kept on the turn so a text selection inside it can find its fork point.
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
    action('Edit', 'Edit and resend as a new branch; the original stays', () => editMessage(turn, meta));
    action('Rewind', 'Go back to before this message, optionally restoring files', () => rewindTo(meta));
  }
  action('Fork', meta.role === 'user' ? 'New chat with the history before this message' : 'New chat with the history up to here', () =>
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
  state.chatModels[childKey] = { model: state.chosenModel, effort: state.effort };
  bridge.setPrefs({ forks: state.forks, mcpOff: state.mcpOff, chatModels: state.chatModels });
  const cwd = state.cwd;
  state.sidebarSig = '';
  await refreshSessions();
  const session = state.sessionsByKey.get(childKey) || { profileId, sessionId: r.sessionId, cwd, title, lastModified: Date.now() };
  await openSession(session);
  return session;
}

/** Fork at a message; true once the new chat is open. `title` names it instead of "<title> (fork)". */
async function forkFrom(meta, { title = '' } = {}) {
  const m = await resolveMeta(meta);
  if (!m) {
    showBanner('Could not find that message in the saved chat yet.', 'Wait for the reply to finish, then try again.');
    return false;
  }
  // Forking at your message means "before it": the branch ends with the reply you answered.
  const upTo = m.role === 'user' ? m.parentUuid : m.uuid;
  if (m.role === 'user' && !upTo) {
    await newChat({ keepFolder: true, notice: 'That was the first message, so the fork starts empty.' });
    return true;
  }
  return !!(await branchAt(upTo, m.leg, 'fork', title));
}

/**
 * Why the message in `turn` cannot be forked from right now, or '' when it
 * can. The same fork point as the Fork action under the message.
 */
function forkBlockedReason(turn) {
  if (!turn) return 'Select text inside a single message';
  if (!state.activeSessionId) return 'This chat has no saved session yet: send a message first';
  if (turn.classList.contains('is-queued')) return 'This message is still waiting in the queue';
  if (turn.msgMeta) return '';
  const stream = state.lanes.get(MAIN_LANE)?.stream;
  if (stream && stream.target?.closest?.('.turn') === turn) return 'This reply is still streaming: wait for it to finish';
  if (turn.closest('.card')) return 'Only messages in the main chat can start a side chat';
  return 'This part of the message cannot be a fork point';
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
  cancel.textContent = 'Cancel';
  const save = node('button', 'btn btn-accent btn-sm');
  save.textContent = 'Send as new branch';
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

/** A git push, by command or by a connector's push tool. */
const isPush = (name, input) => (name === 'Bash' && /\bgit\s+push\b/.test(String(input?.command || ''))) || /^mcp__.+__push$/.test(name);

function addToolUse(toolId, name, input, laneKey) {
  if (!state.replaying && (laneKey || MAIN_LANE) === MAIN_LANE && isPush(name, input)) state.pendingPush = toolId;
  if ((name === 'Agent' || name === 'Task') && (laneKey || MAIN_LANE) === MAIN_LANE) trackTask(toolId, input);
  sealStream(laneKey);
  const lane = laneFor(laneKey);
  // The row reads as a verb — "Ran", "Read", "Reply in thread" — with the
  // target beside it. The wire name is kept on the input label, since that is
  // what you need when something looks wrong.
  // File edits open on their diff: red and green lines are what you want to
  // check, not two JSON strings. Everything else keeps its raw input.
  const edits = Diff.editsOf(name, input);
  const card = makeCard(toolVerb(name), summarizeTool(name, input), { status: 'running…', collapsed: !edits });

  if (edits) {
    const { view, added, removed } = diffView(edits);
    const delta = node('span', 'diff-stat');
    delta.innerHTML = `<span class="add">+${added}</span> <span class="del">−${removed}</span>`;
    card.head.insertBefore(delta, card.statusEl);
    card.body.appendChild(view);
    card.body.appendChild(reviewButton(input?.file_path || input?.notebook_path || '', edits));
    const raw = node('details', 'raw-input');
    const sum = node('summary');
    sum.textContent = `${name} input`;
    const pre = node('pre');
    pre.textContent = JSON.stringify(input, null, 2);
    raw.append(sum, pre);
    card.body.appendChild(raw);
  } else {
    const inputLabel = node('div', 'label');
    inputLabel.textContent = `${name} input`;
    const inputPre = node('pre');
    inputPre.textContent = JSON.stringify(input, null, 2);
    card.body.append(inputLabel, inputPre);
  }

  addStep(laneKey, card.root, name, input);
  lane.toolCards.set(toolId, card);
  state.toolIndex.set(toolId, { card, laneKey: lane.key });

  // Writes are the session's outputs.
  if (/^(Write|Edit|NotebookEdit)$/.test(name)) {
    const file = input?.file_path || input?.notebook_path;
    if (file) addOutput(file);
  }

  // A task_started frame may arrive before its tool_use block.
  if (state.pendingTasks.has(toolId)) {
    const info = state.pendingTasks.get(toolId);
    state.pendingTasks.delete(toolId);
    markAsSubsession(toolId, info);
  } else if (SUBAGENT_TOOLS.test(name)) {
    // Replay: the agent index may already know this call spawned a subsession.
    const match = state.agentIndex.find((a) => a.parentToolUseId === toolId);
    if (match) markAsSubsession(toolId, { description: match.title, agentId: match.agentId });
  }
  return card;
}

/** A unified-diff table for one or more edits, with folded unchanged runs. */
function diffView(edits) {
  const view = node('div', 'diff');
  let added = 0;
  let removed = 0;
  edits.forEach((edit, n) => {
    if (n) view.appendChild(node('div', 'diff-sep'));
    const shown = Diff.linesOf(edit);
    // Folding keeps every changed line, so the folded lines count the same.
    const s = Diff.stats(shown);
    added += s.added;
    removed += s.removed;
    // A new file can be long; show the start and let the rest open on demand.
    const LIMIT = 400;
    shown.slice(0, LIMIT).forEach((line) => view.appendChild(diffLine(line)));
    if (shown.length > LIMIT) {
      const more = node('button', 'diff-more');
      more.textContent = `Show ${shown.length - LIMIT} more lines`;
      more.addEventListener('click', () => {
        const frag = document.createDocumentFragment();
        shown.slice(LIMIT).forEach((line) => frag.appendChild(diffLine(line)));
        more.replaceWith(frag);
      });
      view.appendChild(more);
    }
  });
  return { view, added, removed };
}

/**
 * S2: a read-only Sonnet sub-agent reviews this one change and its
 * surroundings, and its short verdict lands under the diff. It never sees
 * the main chat, and the main chat never sees its reading.
 */
function reviewButton(filePath, edits) {
  const wrap = node('div', 'review');
  const button = node('button', 'btn btn-sm');
  button.textContent = 'Review this diff';
  button.title = 'A read-only Sonnet sub-agent checks this change and nearby code. Costs a few cents; reviewing the same change again is free.';
  button.addEventListener('click', async (e) => {
    e.stopPropagation();
    button.disabled = true;
    button.textContent = 'Reviewing…';
    const result = await bridge.reviewDiff({
      profileId: currentProfileId(),
      cwd: state.cwd,
      filePath,
      diff: Diff.diffText(edits),
      // The new text of each edit, so the app can attach the lines around it.
      snippets: edits.filter((ed) => !ed.whole).map((ed) => String(ed.after || '')),
      whole: edits.some((ed) => ed.whole),
    });
    button.remove();
    wrap.appendChild(reviewBody(result));
    autoScroll();
  });
  wrap.appendChild(button);
  return wrap;
}

/** A finished review: its findings, who reviewed and what it cost. */
function reviewBody(result) {
  const out = node('div', 'review-body md');
  if (!result.ok) {
    bannerForKnownError(result.error);
    out.textContent = `Review failed: ${result.error}`;
    out.classList.add('error');
    return out;
  }
  out.innerHTML = renderMarkdown(result.text || 'No findings.');
  const cost = node('div', 'review-cost');
  const label = result.partial ? 'Partial review: the sub-agent ran out of steps' : 'Reviewed by a Sonnet sub-agent';
  cost.textContent = result.cached ? `${label} · saved earlier, no charge` : `${label} · ${money(result.costUsd || 0)}`;
  out.appendChild(cost);
  if (!result.cached) {
    recordSpend(result.costUsd, null, { kind: 'review' });
    renderSpend();
  }
  return out;
}

/**
 * After a turn that changed files, one review of all its changes, unless
 * turned off. One call for the turn costs less than one per edit, and it
 * sees how the changes fit together. It runs in the background.
 */
function autoReviewTurn() {
  if (state.autoReview === 'off' || state.replaying) return;
  const byFile = Diff.editsByFile(state.lanes.get(MAIN_LANE)?.turnItems || []);
  if (!byFile.size) return;
  const files = [...byFile.keys()];
  const one = files.length === 1 ? byFile.get(files[0]) : null;
  const card = node('div', 'review auto-review');
  const head = node('div', 'auto-review-head');
  head.textContent = `Reviewing this turn's changes (${plural(files.length, 'file')})…`;
  card.appendChild(head);
  appendTurn(MAIN_LANE, card);
  const conversationId = state.conversationId;
  bridge.reviewDiff({
    profileId: currentProfileId(),
    cwd: state.cwd,
    filePath: one ? files[0] : `${files.length} files: ${files.map((f) => baseName(f)).join(', ')}`,
    diff: files.map((f) => `### ${f}\n${Diff.diffText(byFile.get(f))}`).join('\n\n'),
    snippets: one ? one.filter((ed) => !ed.whole).map((ed) => String(ed.after || '')) : [],
    whole: Boolean(one?.some((ed) => ed.whole)),
  }).then((result) => {
    // The chat may have been left meanwhile; the card went with it.
    if (!card.isConnected && state.conversationId !== conversationId) return;
    head.textContent = `Review of this turn's changes (${plural(files.length, 'file')})`;
    card.appendChild(reviewBody(result));
    autoScroll();
  });
}

function diffLine(line) {
  if (line.type === 'gap') {
    const gap = node('div', 'diff-gap');
    gap.textContent = `⋯ ${plural(line.count, 'unchanged line')}`;
    return gap;
  }
  const row = node('div', `diff-line ${line.type}`);
  const sign = node('span', 'diff-sign');
  sign.textContent = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
  const text = node('span', 'diff-text');
  text.textContent = line.text || ' ';
  row.append(sign, text);
  return row;
}

function addToolResult(toolId, text, isError, laneKey) {
  if (toolId && toolId === state.pendingPush) {
    state.pushed = !isError;
    state.pendingPush = null;
  }
  const lane = laneFor(laneKey);
  const card = lane.toolCards.get(toolId) || state.toolIndex.get(toolId)?.card;
  const body = text || '(no output)';

  if (!card) {
    const orphan = makeCard('Result', '', { status: isError ? 'error' : 'done' });
    const pre = node('pre');
    pre.textContent = body;
    orphan.body.appendChild(pre);
    if (isError) orphan.root.classList.add('error');
    addStep(laneKey, orphan.root, 'Result', null);
    return;
  }

  // A subagent run in the background answers "launched" first; its findings come later.
  if (state.tasks.has(toolId)) {
    if (/Async agent launched|running in the background/i.test(body)) {
      card.statusEl.textContent = 'running in the background';
      return;
    }
    finishTask(toolId, isError ? 'failed' : 'done');
    settleTaskCard(toolId, isError ? 'failed' : 'done', body);
  }
  card.statusEl.textContent = isError ? 'error' : 'done';
  card.statusEl.classList.add(isError ? 'bad' : 'ok');
  if (isError) card.root.classList.add('error');

  const label = node('div', 'label');
  label.textContent = isError ? 'Error' : 'Output';
  const pre = node('pre');
  pre.textContent = body;
  card.body.append(label, pre);
  if (isError) {
    card.body.hidden = false;
    card.icon.textContent = '▾';
  }
  autoScroll();
}

/* ---------------------------- subsessions ---------------------------- */

/**
 * Turn an existing tool card into a subsession host: a badge, and a nested lane
 * container its subagent's turns render into.
 */
function markAsSubsession(toolId, { description, subagentType, agentId, spawnDepth } = {}) {
  const existing = state.subsessions.get(toolId);
  if (existing) {
    if (agentId && !existing.agentId) existing.agentId = agentId;
    return existing;
  }
  const entry = state.toolIndex.get(toolId);
  if (!entry) return attachSubsessionCard(toolId, { description, subagentType, agentId });

  const { card, laneKey } = entry;
  if (description) card.sub.textContent = description;
  const badge = subagentType || (spawnDepth > 1 ? `nested ×${spawnDepth}` : 'subsession');
  return hostSubsession(toolId, card, { badge, laneKey, agentId });
}

/** Fallback host for a subsession whose spawning card was never seen. */
function attachSubsessionCard(toolId, { description, subagentType, agentId } = {}) {
  const card = makeCard('Subsession', description || '', { collapsed: false });
  appendTurn(MAIN_LANE, card.root);
  state.toolIndex.set(toolId, { card, laneKey: MAIN_LANE });
  return hostSubsession(toolId, card, { badge: subagentType || 'subsession', agentId });
}

/**
 * Make a card the host of a subsession under `key`: a badge, and a nested
 * lane its subagent's turns render into, fetched only when it is opened.
 */
function hostSubsession(key, card, { badge, laneKey = MAIN_LANE, agentId = null }) {
  card.root.classList.add('subsession');
  const tag = node('span', 'subsession-badge');
  tag.textContent = badge;
  card.head.insertBefore(tag, card.statusEl);
  const laneContainer = node('div', 'lane');
  card.body.appendChild(laneContainer);
  const host = { card, laneKey, laneContainer, agentId: agentId || null, loaded: false };
  state.subsessions.set(key, host);
  card.onExpand = () => loadSubsession(key);
  return host;
}

/** Fetch and render one stored subagent transcript, then attach its own children. */
async function loadSubsession(toolId) {
  const host = state.subsessions.get(toolId);
  if (!host || host.loaded || !host.agentId || !state.activeSessionId) return;
  host.loaded = true;

  const loading = node('div', 'lane-loading');
  loading.textContent = 'Loading subsession…';
  host.laneContainer.appendChild(loading);

  const result = await bridge.getSubagentTranscript({
    profileId: currentProfileId(),
    sessionId: state.activeSessionId,
    agentId: host.agentId,
  });
  loading.remove();

  if (!result.ok) {
    const err = node('div', 'lane-loading');
    err.textContent = result.error;
    host.laneContainer.appendChild(err);
    return;
  }

  // A fresh lane, which laneFor binds to this host's container.
  state.lanes.delete(toolId);
  laneFor(toolId);
  renderTurns(result.turns, toolId);
  // Tool calls just rendered may themselves have spawned subagents.
  attachKnownSubsessions();
}

/** Link every indexed subagent to the tool card that spawned it, where present. */
function attachKnownSubsessions() {
  for (const agent of state.agentIndex) {
    if (!agent.parentToolUseId) continue;
    if (state.subsessions.has(agent.parentToolUseId)) {
      const host = state.subsessions.get(agent.parentToolUseId);
      if (!host.agentId) host.agentId = agent.agentId;
      retireOrphanCard(agent.agentId);
      continue;
    }
    if (state.toolIndex.has(agent.parentToolUseId)) {
      markAsSubsession(agent.parentToolUseId, { description: agent.title, agentId: agent.agentId });
      retireOrphanCard(agent.agentId);
    }
  }
}

/**
 * Drop the flat fallback card for an agent that has since been placed under its
 * real parent, so one subsession never appears in two places.
 */
function retireOrphanCard(agentId) {
  const orphan = state.orphanCards.get(agentId);
  if (!orphan) return;
  orphan.turn.remove();
  state.orphanCards.delete(agentId);
  state.subsessions.delete(`orphan:${agentId}`);
  state.lanes.delete(`orphan:${agentId}`);
  updateOrphanHeading();
}

function updateOrphanHeading() {
  const heading = document.querySelector('.orphan-head');
  if (!heading) return;
  const remaining = state.orphanCards.size;
  if (!remaining) heading.remove();
  else heading.textContent = `Subsessions not yet linked to a parent call (${remaining})`;
}

/** Subagents whose parent tool call is nowhere in the rendered tree. */
function renderOrphanSubsessions() {
  const orphans = state.agentIndex.filter(
    (a) => !a.parentToolUseId || !state.toolIndex.has(a.parentToolUseId),
  );
  if (!orphans.length) return;

  const head = node('div', 'orphan-head');
  head.textContent = `Subsessions not yet linked to a parent call (${orphans.length})`;
  dom.messages.appendChild(head);

  for (const agent of orphans) {
    const card = makeCard('Subsession', agent.title, { collapsed: true });
    hostSubsession(`orphan:${agent.agentId}`, card, { badge: 'nested', agentId: agent.agentId });
    const turn = appendTurn(MAIN_LANE, card.root);
    state.orphanCards.set(agent.agentId, { card, turn });
  }
}

/* --------------------------- misc chat parts --------------------------- */

const respond = (requestId, decision, extra = {}) =>
  bridge.respondToPermission({ conversationId: state.conversationId, requestId, decision, ...extra });

/** Replace a card's controls with a one-line outcome. False when it was already settled. */
function settleCard(card, controls, label) {
  if (!card || card.classList.contains('resolved')) return false;
  for (const c of controls) c?.remove();
  card.classList.add('resolved');
  const outcome = node('div', 'permission-outcome');
  outcome.textContent = label;
  card.appendChild(outcome);
  return true;
}

/**
 * Claude asking you something (AskUserQuestion): each question with its
 * options as buttons, plus a free-text "Other". The answers go back as the
 * tool's input, question text to answer, the shape the CLI reads.
 */
function addQuestionCard({ requestId, input }) {
  sealStream(MAIN_LANE);
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const card = node('div', 'permission question-card');
  const answers = {};
  const blocks = [];

  const submit = node('button', 'btn btn-accent btn-sm');
  submit.textContent = 'Send answers';
  const skip = node('button', 'btn btn-sm');
  skip.textContent = 'Skip';
  const refresh = () => {
    submit.disabled = questions.some((q) => !answers[q.question]);
  };

  for (const q of questions) {
    const block = node('div', 'question');
    const head = node('div', 'question-head');
    if (q.header) {
      const chip = node('span', 'question-chip');
      chip.textContent = q.header;
      head.appendChild(chip);
    }
    const text = node('span', 'question-text');
    text.textContent = q.question;
    head.appendChild(text);
    block.appendChild(head);

    const options = node('div', 'question-options');
    const picked = new Set();
    const other = node('input', 'input question-other');
    other.placeholder = 'Other…';
    const sync = () => {
      const typed = other.value.trim();
      const values = [...picked, ...(typed ? [typed] : [])];
      answers[q.question] = values.join(', ');
      refresh();
    };
    for (const opt of q.options || []) {
      const b = node('button', 'question-option');
      const label = node('span', 'question-label');
      label.textContent = opt.label;
      b.appendChild(label);
      if (opt.description) {
        const desc = node('span', 'question-desc');
        desc.textContent = opt.description;
        b.appendChild(desc);
      }
      b.addEventListener('click', () => {
        if (q.multiSelect) {
          if (picked.has(opt.label)) picked.delete(opt.label);
          else picked.add(opt.label);
        } else {
          picked.clear();
          picked.add(opt.label);
          other.value = '';
        }
        for (const sib of options.querySelectorAll('.question-option')) {
          sib.classList.toggle('picked', picked.has(sib.querySelector('.question-label').textContent));
        }
        sync();
      });
      options.appendChild(b);
    }
    other.addEventListener('input', () => {
      if (!q.multiSelect && other.value.trim()) {
        picked.clear();
        for (const sib of options.querySelectorAll('.question-option')) sib.classList.remove('picked');
      }
      sync();
    });
    block.append(options, other);
    card.appendChild(block);
    blocks.push(block);
  }

  const actions = node('div', 'permission-actions');
  actions.append(submit, skip);
  card.appendChild(actions);
  refresh();
  appendTurn(MAIN_LANE, card);
  autoScroll(true);

  submit.addEventListener('click', async () => {
    settleCard(card, [actions, ...blocks.map((b) => b.querySelector('.question-other'))], 'Answered: ' + Object.values(answers).join(' · '));
    for (const b of blocks) b.querySelectorAll('button').forEach((x) => (x.disabled = true));
    await respond(requestId, 'allow', { updatedInput: { ...input, answers } });
  });
  skip.addEventListener('click', async () => {
    settleCard(card, [actions], 'Skipped.');
    await respond(requestId, 'deny', { message: 'The user skipped these questions. Continue with your best judgement, or ask in plain text.' });
  });
}

/**
 * Plan mode's hand-off (ExitPlanMode): the plan as formatted text, with the
 * two choices that matter. Approving also leaves plan mode in the picker.
 */
function addPlanCard({ requestId, input, planText }) {
  sealStream(MAIN_LANE);
  const card = node('div', 'permission plan-card');
  const title = node('div', 'permission-title');
  title.textContent = 'Claude has a plan';
  const body = node('div', 'plan-body md');
  body.innerHTML = renderMarkdown(planText || input?.plan || JSON.stringify(input, null, 2));
  const actions = node('div', 'permission-actions');
  const approve = node('button', 'btn btn-accent btn-sm');
  approve.textContent = 'Approve plan';
  const keep = node('button', 'btn btn-sm');
  keep.textContent = 'Keep planning';
  const note = node('input', 'input plan-note');
  note.placeholder = 'What should change? (optional)';
  actions.append(approve, keep, note);
  card.append(title, body, actions);
  appendTurn(MAIN_LANE, card);
  autoScroll(true);

  approve.addEventListener('click', async () => {
    settleCard(card, [actions], 'Plan approved.');
    await respond(requestId, 'allow');
    state.permissionMode = 'default';
    dom.permissionMode.value = 'default';
  });
  keep.addEventListener('click', async () => {
    const why = note.value.trim();
    settleCard(card, [actions], why ? `Keep planning: ${why}` : 'Keep planning.');
    await respond(requestId, 'deny', {
      message: why ? `Keep planning. The user wants this changed: ${why}` : 'Keep planning; the user is not ready to start.',
    });
  });
}

const runningAgents = () => (state.bgTasks || []).filter((t) => t.subagentType || /agent/i.test(t.taskType || ''));

/**
 * An answer written while subagents still work in the background reads as
 * final when it is not. Say so under it, and say again when they are done.
 */
function markIfNotFinal() {
  const n = runningAgents().length;
  if (!n || state.replaying) return;
  const card = node('div', 'notice warn not-final');
  card.textContent = `Not final: ${n} subagent${n === 1 ? ' is' : 's are'} still working. Their findings arrive in follow-up replies.`;
  appendTurn(MAIN_LANE, card);
  state.notFinalMarker = card;
}

function updateNotFinalMarker() {
  const card = state.notFinalMarker;
  if (!card?.isConnected) return;
  const n = runningAgents().length;
  if (n) {
    card.textContent = `Not final: ${n} subagent${n === 1 ? ' is' : 's are'} still working. Their findings arrive in follow-up replies.`;
    return;
  }
  card.classList.remove('warn');
  card.textContent = 'All subagents have reported back; their findings are in the replies below.';
  state.notFinalMarker = null;
}

/**
 * One card per subagent, in view (not folded into the steps): its name and
 * "In progress" when it launches, flipped to Finished, Stopped or Failed when
 * it reports, with its findings inside.
 */
function addTaskCard(toolId, input) {
  sealStream(MAIN_LANE);
  const box = node('details', 'task-card running');
  box.dataset.toolId = toolId;
  const head = node('summary');
  const name = node('span', 'task-name');
  name.textContent = input?.description || 'Subagent';
  const pill = node('span', 'task-pill');
  pill.textContent = 'In progress';
  head.append(name, pill);
  const body = node('div', 'task-body md');
  body.innerHTML = `<p class="muted">Working on: ${escapeHtml(String(input?.prompt || '').slice(0, 300))}${String(input?.prompt || '').length > 300 ? '…' : ''}</p>`;
  box.append(head, body);
  appendTurn(MAIN_LANE, box).classList.add('task-card-row');
  state.taskCards.set(toolId, { box, pill, body, name: name.textContent });
}

const TASK_LABELS = { done: 'Finished', stopped: 'Stopped', failed: 'Failed', running: 'In progress' };

/** Flip a subagent's card to its outcome, with its findings. */
function settleTaskCard(toolId, status, result) {
  const card = state.taskCards.get(toolId);
  if (!card) return null;
  card.box.className = `task-card ${status}`;
  card.pill.textContent = TASK_LABELS[status] || status;
  if (result) {
    card.body.innerHTML = renderMarkdown(result);
    card.box.open = true;
  } else if (status !== 'done') {
    card.body.innerHTML = '<p>It returned no findings. Ask Claude to run it again if you need them.</p>';
    card.box.open = true;
  }
  return card;
}

/** The card for a notice that names an agent but not its call. */
const taskCardByName = (name) => [...state.taskCards.entries()].find(([, c]) => c.name === name)?.[0] || null;

/**
 * A background subagent's report arrives later, as a message Claude Code
 * adds to the chat. Its card flips in place; a one-line note here says so
 * and goes to it, since the card may be far above.
 */
function addTaskResult({ toolId, status, summary, result }) {
  const named = /"([^"]+)"/.exec(summary || '')?.[1];
  const id = (toolId && state.taskCards.has(toolId) && toolId) || (named && taskCardByName(named)) || toolId;
  const outcome = result || status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'stopped';
  const card = settleTaskCard(id, outcome, result);
  finishTask(id, outcome, { description: named });
  const old = id ? state.toolIndex.get(id)?.card : null;
  if (old) old.statusEl.textContent = TASK_LABELS[outcome].toLowerCase();
  const note = node('button', `task-note ${outcome}`);
  note.textContent = `${card?.name || named || 'A subagent'}: ${TASK_LABELS[outcome].toLowerCase()}${result ? '. Findings are in its card' : ', with no findings'} ↑`;
  note.addEventListener('click', () => revealTask(id));
  appendTurn(MAIN_LANE, note).classList.add('task-card-row');
  // No card at all (older history): show the findings right here.
  if (!card && result) {
    const box = node('details', 'task-card done');
    box.open = true;
    const head = node('summary');
    head.textContent = `Findings: ${named || summary || 'a subagent'}`;
    const body = node('div', 'task-body md');
    body.innerHTML = renderMarkdown(result);
    box.append(head, body);
    appendTurn(MAIN_LANE, box).classList.add('task-card-row');
  }
  updateNotFinalMarker();
}

/** A subagent call starts: list it as running. */
function trackTask(toolId, input) {
  if (!toolId) return;
  state.tasks.set(toolId, {
    toolId,
    description: input?.description || 'Subagent',
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    // Live: timed since now. Replayed history has no start time worth showing.
    live: !state.replaying,
  });
  addTaskCard(toolId, input);
  renderBackgroundTasks();
}

/** A subagent's outcome: done with findings, or stopped without. */
function finishTask(toolId, status, { description } = {}) {
  let task = toolId ? state.tasks.get(toolId) : null;
  if (!task && description) task = [...state.tasks.values()].find((t) => t.description === description);
  if (!task) return;
  task.status = status;
  task.finishedAt = Date.now();
  renderBackgroundTasks();
}

/** Scroll to a subagent's findings, or its card, and open them. */
function revealTask(toolId) {
  const findings = state.taskCards.get(toolId)?.box || null;
  const target = findings || state.toolIndex.get(toolId)?.card?.root;
  if (!target) return;
  // Open any folded "Worked" box it sits in, then the card itself.
  for (let el = target.parentElement; el; el = el.parentElement) {
    if (el.classList?.contains('work-body') || el.classList?.contains('steps-body')) el.hidden = false;
  }
  if (findings) findings.open = true;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1500);
}

/** Text Claude Code added to the chat by itself, as a closed card among the steps. */
function addMetaNote(text, laneKey) {
  const skill = /Base directory for this skill:\s*(\S+)/.exec(text || '');
  const name = skill ? `Instructions for skill ${baseName(skill[1])}` : 'Added by Claude Code';
  const card = makeCard('Loaded', name, { collapsed: true });
  const pre = node('pre');
  pre.textContent = text;
  card.body.appendChild(pre);
  addStep(laneKey, card.root, 'Meta', null);
}

/** A card the app answered for you, e.g. when a mode change covered it. */
function settlePermissionCard(requestId, text) {
  const card = [...document.querySelectorAll('.permission')].find((c) => c.dataset.requestId === requestId);
  settleCard(card, [card?.querySelector('.permission-actions')], text);
}

/* ------------------------- held peer messages ------------------------- */

const HOLD_OUTCOMES = {
  delivered: 'Delivered.',
  denied: 'Denied.',
  expired: 'Expired: no one answered in time.',
  refused: 'Refused by your settings.',
  dropped: 'Dropped by Claude Code.',
  discarded: 'Discarded: the chat ended first.',
  gone: 'No longer waiting: it was already delivered or dropped.',
};

const holdCard = (holdId) => [...document.querySelectorAll('.peer-hold-card')].find((c) => c.dataset.holdId === holdId);

/** "4:05 left" until the deadline; the timer lives on the card and ends with it. */
function tickHoldCountdown(card) {
  clearTimeout(card.holdTimer);
  const clock = card.querySelector('.peer-hold-clock');
  const expiresAt = Number(card.dataset.expiresAt);
  if (!clock || !expiresAt || card.classList.contains('resolved')) return;
  const left = Math.ceil((expiresAt - Date.now()) / 1000);
  if (left <= 0) {
    clock.textContent = 'Expiring…';
    return;
  }
  clock.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left to answer`;
  card.holdTimer = setTimeout(() => tickHoldCountdown(card), 1000);
}

/** Fill a held-message card from its event; a repeat for the same holdId updates it. */
function fillHoldCard(card, event) {
  const title = card.querySelector('.permission-title');
  const who = node('strong');
  who.textContent = event.name || event.fromSession || 'another session';
  title.replaceChildren('A message from ', who, ' is waiting');

  const preview = card.querySelector('pre');
  const notes = [];
  if (typeof event.preview === 'string' && event.preview) {
    preview.textContent = event.preview;
    preview.hidden = false;
    if (event.previewCut) notes.push('Shortened.');
  } else {
    preview.hidden = true;
    notes.push('No preview from Claude Code.');
  }
  if (event.otherBlocks > 0) notes.push(`${event.otherBlocks} attachment${event.otherBlocks > 1 ? 's' : ''} not shown.`);
  notes.push(event.canDeliver
    ? 'It runs with a different permission mode, so Claude has not seen it. Deliver hands it to Claude.'
    : 'Your settings hold messages from other sessions: it can only be denied here.');
  card.querySelector('.peer-hold-note').textContent = notes.join(' ');

  card.querySelector('.peer-hold-deliver').hidden = !event.canDeliver;
  if (event.expiresAt) card.dataset.expiresAt = String(event.expiresAt);
  else delete card.dataset.expiresAt;
  card.querySelector('.peer-hold-clock').hidden = !event.expiresAt;
  tickHoldCountdown(card);
}

/** Settle a held-message card with its outcome; a "waiting" one takes its final word too. */
function settleHoldCard(card, label) {
  if (!card) return;
  clearTimeout(card.holdTimer);
  // It is no longer waiting: the title says what it was.
  const tail = card.querySelector('.permission-title')?.lastChild;
  if (tail?.nodeType === Node.TEXT_NODE) tail.textContent = ' was held';
  if (card.dataset.waiting) {
    delete card.dataset.waiting;
    const outcome = card.querySelector(':scope > .permission-outcome:not(.peer-hold-note):not(.peer-hold-clock)');
    if (outcome) outcome.textContent = label;
    return;
  }
  settleCard(card, [card.querySelector('.permission-actions'), card.querySelector('.peer-hold-clock')], label);
}

/**
 * Another session's message that Claude Code holds until a person answers
 * (`peer-hold`). The preview is the sender's untrusted words, shown as text.
 * Everything the card needs is on it, so a background chat's replay builds the
 * same card, and its countdown runs from the absolute deadline.
 */
function handleHeldPeerMessage(event) {
  const existing = holdCard(event.holdId);
  if (existing) {
    if (!existing.classList.contains('resolved')) fillHoldCard(existing, event);
    return;
  }
  sealStream(MAIN_LANE);
  const conversationId = event.conversationId || state.conversationId;
  const card = node('div', 'permission peer-hold-card');
  card.dataset.holdId = event.holdId;
  const preview = node('pre', 'quoted');
  const note = node('div', 'permission-outcome peer-hold-note');
  const clock = node('div', 'permission-outcome peer-hold-clock');
  const actions = node('div', 'permission-actions');
  const deliver = node('button', 'btn btn-accent btn-sm peer-hold-deliver');
  deliver.textContent = 'Deliver';
  const deny = node('button', 'btn btn-sm');
  deny.textContent = 'Deny';
  actions.append(deliver, deny);
  card.append(node('div', 'permission-title'), preview, note, clock, actions);
  fillHoldCard(card, event);

  const answer = async (decision) => {
    deliver.disabled = deny.disabled = true;
    const r = await bridge.decideHeldPeer({ conversationId, holdId: event.holdId, decision });
    if (!r?.ok) {
      if (/no longer running/i.test(r?.error || '')) return settleHoldCard(card, 'No longer waiting: the chat is closed.');
      note.textContent = `Could not answer: ${r?.error || 'unknown error'}`;
      deliver.disabled = deny.disabled = false;
      return;
    }
    if (r.outcome === 'not-decidable') {
      // A setting now holds it: it stays held, and can only be denied.
      deliver.hidden = true;
      deny.disabled = false;
      note.textContent = 'Your settings now hold this message: it can only be denied here.';
      return;
    }
    if (r.outcome === 'waiting') {
      settleHoldCard(card, 'Delivered when Claude is free to read it.');
      card.dataset.waiting = '1';
      return;
    }
    settleHoldCard(card, HOLD_OUTCOMES[r.outcome] || (decision === 'deliver' ? HOLD_OUTCOMES.delivered : HOLD_OUTCOMES.denied));
  };
  deliver.addEventListener('click', () => answer('deliver'));
  deny.addEventListener('click', () => answer('deny'));

  appendTurn(MAIN_LANE, card);
  autoScroll(true);
}

/** A held message delivered, denied, expired or dropped (`peer-hold-settled`). */
function handleHeldPeerSettled(event) {
  settleHoldCard(holdCard(event.holdId), HOLD_OUTCOMES[event.outcome] || `Ended: ${event.outcome}.`);
}

function addPermissionRequest(event) {
  if (event.toolName === 'AskUserQuestion') return addQuestionCard(event);
  if (event.toolName === 'ExitPlanMode') return addPlanCard(event);
  const { requestId, toolName, input } = event;
  sealStream(MAIN_LANE);
  const card = node('div', 'permission');
  card.dataset.requestId = requestId;
  const title = node('div', 'permission-title');
  title.innerHTML = `Claude wants to use <strong>${escapeHtml(toolName)}</strong>`;

  // An edit is approved on what it changes, so show the diff, not the JSON.
  const edits = Diff.editsOf(toolName, input);
  let detail;
  if (edits) {
    detail = node('div', 'permission-diff');
    const where = node('div', 'permission-file');
    where.textContent = summarizeTool(toolName, input);
    detail.append(where, diffView(edits).view);
  } else {
    detail = node('pre');
    detail.textContent = summarizeTool(toolName, input) || JSON.stringify(input, null, 2);
  }

  const actions = node('div', 'permission-actions');
  const allow = node('button', 'btn btn-accent btn-sm');
  allow.textContent = 'Allow once';
  const always = node('button', 'btn btn-sm');
  always.textContent = 'Allow always';
  const deny = node('button', 'btn btn-sm');
  deny.textContent = 'Deny';
  actions.append(allow, always, deny);

  card.append(title, detail, actions);
  appendTurn(MAIN_LANE, card);
  autoScroll(true);

  const resolve = (decision, label) => {
    settleCard(card, [actions], label);
    return respond(requestId, decision);
  };

  allow.addEventListener('click', () => resolve('allow', 'Allowed once.'));
  always.addEventListener('click', () => resolve('allow-always', 'Allowed for this session.'));
  deny.addEventListener('click', () => resolve('deny', 'Denied.'));
}

/** Errors with a known fix get a banner saying what to do, not just the message. */
function bannerForKnownError(text) {
  if (/Failed to authenticate|auth login|login reached its time limit|OAuth token has expired/i.test(text || '')) {
    showBanner('Claude Code needs you to sign in again.', `Open ${IS_MAC ? 'Terminal' : 'a terminal'} and run: claude auth login (then send your message again).`);
  }
}

function addNotice(text, level = 'info') {
  if (level === 'error' || level === 'warn') bannerForKnownError(text);
  sealStream(MAIN_LANE);
  const notice = node('div', `notice ${level}`);
  notice.textContent = text;
  appendTurn(MAIN_LANE, notice);
}

/**
 * A one-line offer in the transcript with its ways out. Each button is
 * `{ label, accent, keep, run }`; a click takes the card away unless `keep`.
 */
function nudgeCard(className, text, buttons) {
  const card = node('div', `notice nudge${className ? ` ${className}` : ''}`);
  const say = node('span');
  say.textContent = text;
  card.appendChild(say);
  for (const { label, accent = false, keep = false, run } of buttons) {
    const button = node('button', `btn btn-sm${accent ? ' btn-accent' : ''}`);
    button.textContent = label;
    button.addEventListener('click', () => {
      if (!keep) card.remove();
      run();
    });
    card.appendChild(button);
  }
  appendTurn(MAIN_LANE, card);
  return card;
}

/* ----------------------------- compaction ----------------------------- */

/**
 * A compaction, asked for or automatic, as one card in the main lane:
 * "Compacting… 12s" while it runs, then what it saved or why it failed.
 * The timer lives on the card, so a chat parked in the background keeps
 * counting, and a card that was cleared away stops.
 */
function handleCompactEvent(event) {
  const running = [...dom.messages.querySelectorAll('.compact-card.running')].pop() || null;
  if (event.state === 'running') {
    if (!running) startCompactCard(event.at);
    return;
  }
  const card = running || newCompactCard();
  stopCompactTimer(card);
  card.classList.remove('running');
  const text = card.querySelector('.compact-text');
  const elapsed = card.querySelector('.compact-elapsed');
  elapsed.textContent = '';
  if (event.state === 'failed') {
    card.classList.add('error');
    text.textContent = `Compaction failed${event.error ? `: ${event.error}` : ''}`;
    return;
  }
  card.classList.add('done');
  text.textContent = compactDoneText(event, card._compactStartedAt);
}

/** "Auto-compacted 182K → 24K tokens in 34s"; leaves out what the event did not say. */
function compactDoneText({ trigger, preTokens, postTokens, durationMs }, startedAt) {
  let text = trigger === 'auto' ? 'Auto-compacted' : 'Compacted';
  if (typeof preTokens === 'number' && typeof postTokens === 'number') text += ` ${formatTokens(preTokens)} → ${formatTokens(postTokens)} tokens`;
  const took = formatDuration(typeof durationMs === 'number' ? durationMs : startedAt ? Date.now() - startedAt : null);
  return took ? `${text} in ${took}` : text;
}

function newCompactCard() {
  sealStream(MAIN_LANE);
  const card = node('div', 'notice compact-card');
  card.innerHTML = '<span class="spin-glyph" aria-hidden="true">↻</span><span class="compact-text"></span><span class="compact-elapsed"></span>';
  appendTurn(MAIN_LANE, card);
  return card;
}

function startCompactCard(at) {
  const card = newCompactCard();
  card.classList.add('running');
  card.querySelector('.compact-text').textContent = 'Compacting…';
  card._compactStartedAt = typeof at === 'number' ? at : Date.now();
  const tick = () => {
    if (!card.isConnected && !compactCardParked(card)) return stopCompactTimer(card);
    card.querySelector('.compact-elapsed').textContent = formatDuration(Date.now() - card._compactStartedAt) || '0s';
  };
  tick();
  card._compactTimer = setInterval(tick, 1000);
  return card;
}

function stopCompactTimer(card) {
  if (card._compactTimer) clearInterval(card._compactTimer);
  card._compactTimer = null;
}

/** Is the card in a chat parked in the background, rather than cleared away? */
const compactCardParked = (card) => [...state.views.values()].some((v) => (v.nodes || []).some((n) => n === card || n.contains?.(card)));

function addTurnFooter({ costUsd, durationMs, subtype }) {
  const bits = [];
  if (subtype && subtype !== 'success') bits.push(subtype.replace(/_/g, ' '));
  if (typeof durationMs === 'number') bits.push(`${(durationMs / 1000).toFixed(1)}s`);
  if (typeof costUsd === 'number') bits.push(`$${costUsd.toFixed(4)}`);
  if (!bits.length) return;
  const foot = node('div', 'turn-foot');
  foot.textContent = bits.join(' · ');
  appendTurn(MAIN_LANE, foot);
}

/** Render a stored turn list into a lane. */
function renderTurns(turns, laneKey) {
  const wasReplaying = state.replaying;
  state.replaying = true;
  try {
    renderStoredTurns(turns, laneKey);
  } finally {
    sealSteps(laneKey);
    if (laneKey === MAIN_LANE) finishTurnGroup(laneKey);
    state.replaying = wasReplaying;
  }
}

/* ----------------------------- turn groups ----------------------------- */

/**
 * Mark where a turn's work starts: everything after this point, up to the
 * final answer, folds into one "worked" row when the turn ends — the way
 * Claude Code's own app shows a finished turn. The answer stays in view.
 */
function startTurnGroup(laneKey) {
  const lane = laneFor(laneKey);
  lane.turnAnchor = lane.container.lastElementChild;
  lane.turnItems = [];
  lane.turnOpen = true;
  lane.outline = null;
  lane.turnPlan = null;
}

function finishTurnGroup(laneKey, durationMs) {
  const lane = state.lanes.get(laneKey);
  if (!lane?.turnOpen) return;
  lane.turnOpen = false;
  sealSteps(laneKey);
  if (lane.outline) {
    lane.outline.classList.remove('live');
    renderOutline(lane);
  }

  const work = [];
  for (let n = lane.turnAnchor ? lane.turnAnchor.nextElementSibling : lane.container.firstElementChild; n; n = n.nextElementSibling) {
    work.push(n);
  }
  // The answer is the last thing Claude said; footers and notices after it stay put.
  let answer = -1;
  work.forEach((n, i) => {
    if (n.querySelector(':scope > .bubble-assistant')) answer = i;
  });
  const end = answer === -1 ? work.length : answer;
  const fold = work
    .slice(0, end)
    .filter((n) => !n.classList.contains('turn-outline-row') && !n.classList.contains('task-card-row'))
    .filter((n) => !n.querySelector(':scope > .turn-foot, :scope > .permission:not(.resolved), .bubble-user'));
  const hasWork = fold.some((n) => n.querySelector('.card, .steps'));
  if (fold.length < 2 || !hasWork) return;

  const turn = node('div', 'turn');
  const box = node('div', 'work');
  const head = node('button', 'work-head');
  const label = node('span', 'work-label');
  const took = formatDuration(durationMs);
  const items = lane.turnItems || [];
  const tools = items.filter((i) => i.name !== 'Thinking').length;
  label.textContent = took ? `Worked for ${took}` : 'Worked';
  const detail = node('span', 'work-detail');
  detail.textContent = tools ? summarizeSteps(items) : `${fold.length} steps`;
  const caret = node('span', 'steps-caret', CARET_SVG);
  head.append(label, detail, caret);
  const body = node('div', 'work-body');
  body.hidden = true;
  head.addEventListener('click', () => {
    body.hidden = !body.hidden;
    box.classList.toggle('open', !body.hidden);
  });
  fold[0].before(turn);
  body.append(...fold);
  box.append(head, body);
  turn.appendChild(box);
}

/** Fold or unfold every step group, turn and card in the transcript. */
function setTranscriptOpen(open) {
  for (const work of dom.messages.querySelectorAll('.work')) {
    work.classList.toggle('open', open);
    work.querySelector(':scope > .work-body').hidden = !open;
  }
  for (const steps of dom.messages.querySelectorAll('.steps')) {
    steps.classList.toggle('open', open);
    steps.querySelector(':scope > .steps-body').hidden = !open;
  }
  if (!open) {
    for (const card of dom.messages.querySelectorAll('.card')) {
      const body = card.querySelector(':scope > .card-body');
      const icon = card.querySelector(':scope > .card-head > .card-icon');
      if (body) body.hidden = true;
      if (icon) icon.textContent = '▸';
    }
  }
}

function renderStoredTurns(turns, laneKey) {
  const main = laneKey === MAIN_LANE;
  for (const turn of turns) {
    if (turn.role === 'user') {
      if (main) finishTurnGroup(laneKey);
      addUserMessage(turn.text, laneKey, turn.parts, { uuid: turn.uuid, parentUuid: turn.parentUuid, leg: turn.leg });
      if (main) startTurnGroup(laneKey);
    } else if (turn.role === 'assistant') addAssistantText(turn.text, laneKey, 'text', { uuid: turn.uuid, leg: turn.leg });
    else if (turn.role === 'thinking') addAssistantText(turn.text, laneKey, 'thinking');
    else if (turn.role === 'meta') addMetaNote(turn.text, laneKey);
    else if (turn.role === 'task-result') addTaskResult(turn);
    else if (turn.role === 'tool-use') addToolUse(turn.toolId, turn.name, turn.input, laneKey);
    else if (turn.role === 'tool-result') addToolResult(turn.toolId, turn.text, turn.isError, laneKey);
  }
}
