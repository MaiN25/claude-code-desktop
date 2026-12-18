'use strict';
/*
 * Subagents: a subsession nested in the card of the call that spawned it,
 * loaded when opened, and a task card in view per subagent with its Stop
 * button, its outcome and its findings. Split from transcript.js.
 */

/* ---------------------------- subsessions ---------------------------- */

/**
 * Turn an existing tool card into a subsession host: a badge, and a nested lane
 * container its subagent's turns render into.
 */
function markAsSubsession(toolId, { description, subagentType, agentId, spawnDepth, taskId } = {}) {
  // The CLI's task id is what stopping one subagent needs.
  const tracked = state.tasks.get(toolId);
  if (tracked && taskId && !tracked.taskId) tracked.taskId = taskId;
  const existing = state.subsessions.get(toolId);
  if (existing) {
    if (agentId && !existing.agentId) existing.agentId = agentId;
    return existing;
  }
  const entry = state.toolIndex.get(toolId);
  if (!entry) return attachSubsessionCard(toolId, { description, subagentType, agentId });

  const { card, laneKey } = entry;
  if (description) card.sub.textContent = description;
  const badge = subagentType || (spawnDepth > 1 ? `nested ×${spawnDepth}` : 'subagent');
  return hostSubsession(toolId, card, { badge, laneKey, agentId });
}

/** Fallback host for a subsession whose spawning card was never seen. */
function attachSubsessionCard(toolId, { description, subagentType, agentId } = {}) {
  const card = makeCard('Subagent', description || '', { collapsed: false });
  appendTurn(MAIN_LANE, card.root);
  state.toolIndex.set(toolId, { card, laneKey: MAIN_LANE });
  return hostSubsession(toolId, card, { badge: subagentType || 'subagent', agentId });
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
  loading.textContent = 'Loading subagent transcript…';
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
  else heading.textContent = `Subagents not yet linked to a parent call (${remaining})`;
}

/** Subagents whose parent tool call is nowhere in the rendered tree. */
function renderOrphanSubsessions() {
  const orphans = state.agentIndex.filter(
    (a) => !a.parentToolUseId || !state.toolIndex.has(a.parentToolUseId),
  );
  if (!orphans.length) return;

  const head = node('div', 'orphan-head');
  head.textContent = `Subagents not yet linked to a parent call (${orphans.length})`;
  dom.messages.appendChild(head);

  for (const agent of orphans) {
    const card = makeCard('Subagent', agent.title, { collapsed: true });
    hostSubsession(`orphan:${agent.agentId}`, card, { badge: 'nested', agentId: agent.agentId });
    const turn = appendTurn(MAIN_LANE, card.root);
    state.orphanCards.set(agent.agentId, { card, turn });
  }
}

/* ---------------------------- subagent tasks ---------------------------- */

const runningAgents = () => (state.bgTasks || []).filter((t) => t.subagentType || /agent/i.test(t.taskType || ''));

const notFinalText = (n) => `Not final: ${n} subagent${n === 1 ? ' is' : 's are'} still working. Their findings arrive in follow-up replies.`;

/**
 * An answer written while subagents still work in the background reads as
 * final when it is not. Say so under it, and say again when they are done.
 */
function markIfNotFinal() {
  const n = runningAgents().length;
  if (!n || state.replaying) return;
  const card = node('div', 'notice warn');
  card.textContent = notFinalText(n);
  appendTurn(MAIN_LANE, card);
  state.notFinalMarker = card;
}

function updateNotFinalMarker() {
  const card = state.notFinalMarker;
  if (!card?.isConnected) return;
  const n = runningAgents().length;
  if (n) {
    card.textContent = notFinalText(n);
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
  let stop = null;
  let stopError = null;
  // Replayed history has no live task to stop.
  if (!state.replaying) {
    stopError = node('span', 'task-stop-error');
    stopError.hidden = true;
    stop = node('button', 'task-stop');
    stop.type = 'button';
    stop.textContent = 'Stop';
    stop.title = 'Stop this subagent; the chat keeps going';
    stop.addEventListener('click', (e) => {
      // Inside <summary>: do not fold the card.
      e.preventDefault();
      e.stopPropagation();
      stopSubagent(toolId);
    });
    head.append(stopError, stop);
  }
  const body = node('div', 'task-body md');
  const prompt = String(input?.prompt || '');
  body.innerHTML = `<p class="muted">Working on: ${escapeHtml(prompt.slice(0, 300))}${prompt.length > 300 ? '…' : ''}</p>`;
  box.append(head, body);
  appendTurn(MAIN_LANE, box).classList.add('task-card-row');
  state.taskCards.set(toolId, { box, pill, body, name: name.textContent, stop, stopError });
}

/** The CLI's task id for a subagent call: from its task_started frame, else the one live task by that name. */
function subagentTaskId(task) {
  if (task.taskId) return task.taskId;
  const live = runningAgents().filter((t) => t.description === task.description);
  return live.length === 1 ? live[0].taskId : null;
}

/** The card's Stop button and error, from the task's stopping state. */
function showTaskStop(toolId) {
  const card = state.taskCards.get(toolId);
  const task = state.tasks.get(toolId);
  if (!card?.stop || !task) return;
  card.stop.disabled = Boolean(task.stopping);
  card.stop.textContent = task.stopping ? 'Stopping…' : 'Stop';
  card.stopError.textContent = task.stopError || '';
  card.stopError.hidden = !task.stopError;
}

/**
 * Stop one subagent and leave the chat running. It reads Stopping… until the
 * task's own events settle it as stopped; a failure shows on its card and row.
 */
async function stopSubagent(toolId) {
  const task = state.tasks.get(toolId);
  if (!task || task.status !== 'running' || task.stopping) return;
  const taskId = subagentTaskId(task);
  const conversationId = state.conversationId;
  if (!taskId || !conversationId) {
    task.stopError = 'Cannot stop it from here: its task is not known yet.';
  } else {
    if (!task.taskId) {
      // Found by name in the live list: keep it, so leaving the list reads as stopped.
      task.taskId = taskId;
      task.listed = true;
    }
    task.stopping = true;
    task.stopError = null;
    showTaskStop(toolId);
    renderBackgroundTasks();
    const r = await bridge.stopTask({ conversationId, taskId }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
    if (!r?.ok) {
      task.stopping = false;
      task.stopError = r?.error || 'Could not stop it.';
    }
  }
  showTaskStop(toolId);
  renderBackgroundTasks();
}

const TASK_LABELS = { done: 'Finished', stopped: 'Stopped', failed: 'Failed', running: 'In progress' };

/** Flip a subagent's card to its outcome, with its findings. */
function settleTaskCard(toolId, status, result) {
  const card = state.taskCards.get(toolId);
  if (!card) return null;
  card.box.className = `task-card ${status}`;
  card.pill.textContent = TASK_LABELS[status] || status;
  if (status !== 'running') {
    card.stop?.remove();
    card.stopError?.remove();
  }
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
  task.stopping = false;
  task.stopError = null;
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
