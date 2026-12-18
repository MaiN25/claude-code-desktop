'use strict';
/*
 * Subagents: a subsession nested in the card of the call that spawned it,
 * loaded when opened. A subagent the main chat starts is one row among the
 * steps, in launch order: its status, its Stop button, then its findings and
 * its transcript when opened. Split from transcript.js.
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
  const host = { card, laneKey, laneContainer, agentId: agentId || null, loaded: false };
  state.subsessions.set(key, host);
  if (card.transcript) {
    // An agent row: findings first, the transcript behind its own toggle.
    card.transcript.hidden = false;
    card.transcript.appendChild(laneContainer);
    card.transcript.addEventListener('toggle', () => {
      if (card.transcript.open) loadSubsession(key);
    });
  } else {
    card.body.appendChild(laneContainer);
    card.onExpand = () => loadSubsession(key);
  }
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
 * One such line: a later turn's moves it down rather than adding another.
 */
function markIfNotFinal() {
  const n = runningAgents().length;
  if (!n || state.replaying) return;
  if (state.notFinalMarker?.isConnected) state.notFinalMarker.closest('.turn')?.remove();
  const card = node('div', 'notice warn agents-pending');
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
  card.textContent = 'All subagents have reported back.';
  state.notFinalMarker = null;
}

const AGENT_STATUSES = ['running', 'done', 'failed', 'stopped'];
const AGENT_ICONS = { running: 'refresh', done: 'check', failed: 'alert', stopped: 'stop' };

/**
 * Fill an Agent call's card as its row: findings first (what it was asked,
 * until it reports), its transcript behind its own toggle once known, and
 * the raw input folded away. The pill and Stop come with `trackTask`.
 */
function fillAgentRow(card, name, input) {
  card.root.classList.add('agent-row');
  card.statusEl.classList.add('agent-pill');
  const findings = node('div', 'agent-findings md');
  const prompt = String(input?.prompt || '');
  findings.innerHTML = `<p class="muted">Working on: ${escapeHtml(prompt.slice(0, 300))}${prompt.length > 300 ? '…' : ''}</p>`;
  // Hosted by hostSubsession when the subagent is known; fetched when opened.
  const transcript = node('details', 'agent-transcript');
  transcript.hidden = true;
  const sum = node('summary');
  sum.textContent = 'Subagent transcript';
  transcript.appendChild(sum);
  const raw = node('details', 'raw-input');
  const rawSum = node('summary');
  rawSum.textContent = `${name} input`;
  raw.append(rawSum, toolInputPre(input));
  card.body.append(findings, transcript, raw);
  card.findings = findings;
  card.transcript = transcript;
}

/** A subagent's row as the one place it shows: its pill, its Stop, its findings. */
function addAgentRow(toolId, card, input) {
  state.taskCards.set(toolId, { card, box: card.root, pill: card.statusEl, body: card.findings, name: input?.description || 'Subagent' });
  showAgentStatus(toolId, 'running');
}

/** The row's pill, classes, Stop and the tallies of the groups it sits in. */
function showAgentStatus(toolId, status) {
  const entry = state.taskCards.get(toolId);
  if (!entry) return;
  const { card } = entry;
  card.root.classList.remove(...AGENT_STATUSES);
  card.root.classList.add(status);
  card.root.dataset.status = status;
  card.statusEl.textContent = '';
  card.statusEl.append(icon(AGENT_ICONS[status] || 'check', { size: 12 }), document.createTextNode(status));
  showTaskStop(toolId);
  refreshAgentTallies(card.root);
}

/** "2 of 4 agents running" on the folded heads around a row. */
function refreshAgentTallies(el) {
  for (let box = el.parentElement; box; box = box.parentElement) {
    if (box.classList.contains('steps')) showAgentTally(box.querySelector(':scope > .steps-head > .agent-tally'), box);
    else if (box.classList.contains('work')) showAgentTally(box.querySelector(':scope > .work-head > .agent-tally'), box);
  }
}

function showAgentTally(span, box) {
  if (!span) return;
  const text = agentTally([...box.querySelectorAll('.agent-row')].map((r) => r.dataset.status));
  span.textContent = text;
  span.hidden = !text;
}

/** The CLI's task id for a subagent call: from its task_started frame, else the one live task by that name. */
function subagentTaskId(task) {
  if (task.taskId) return task.taskId;
  const live = runningAgents().filter((t) => t.description === task.description);
  return live.length === 1 ? live[0].taskId : null;
}

/** The row's Stop button and error, from the task's stopping state. Only a live, running one has them. */
function showTaskStop(toolId) {
  const box = state.taskCards.get(toolId)?.card.actions;
  const task = state.tasks.get(toolId);
  if (!box) return;
  box.innerHTML = '';
  box.hidden = !(task?.live && task.status === 'running');
  if (box.hidden) return;
  if (task.stopError) {
    const err = node('span', 'task-stop-error');
    err.textContent = 'Could not stop it';
    err.title = task.stopError;
    box.appendChild(err);
  }
  box.appendChild(stopButton({ stopping: task.stopping, error: task.stopError, onStop: () => stopSubagent(toolId) }));
}

/**
 * Stop one subagent and leave the chat running. It reads Stopping… until the
 * task's own events settle it as stopped; a failure shows on its row.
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

/** Flip a subagent's row to its outcome, with its findings. Null when it has no row. */
function settleTaskCard(toolId, status, result) {
  const entry = state.taskCards.get(toolId);
  if (!entry) return null;
  showAgentStatus(toolId, status);
  if (result) entry.body.innerHTML = renderMarkdown(result);
  else if (status !== 'done') entry.body.innerHTML = '<p>It returned no findings. Ask Claude to run it again if you need them.</p>';
  return entry;
}

/** The row for a notice that names an agent but not its call: a running one first. */
function taskCardByName(name) {
  const named = [...state.taskCards.entries()].filter(([, c]) => c.name === name);
  return (named.find(([id]) => state.tasks.get(id)?.status === 'running') || named[0])?.[0] || null;
}

/** True when a row sits in the step group still being added to, where it is in view anyway. */
function inOpenGroup(el) {
  const steps = state.lanes.get(MAIN_LANE)?.steps;
  return Boolean(steps?.body.contains(el));
}

/**
 * A subagent finished after its group closed, maybe far above. Its row
 * changed in place; one line at the end of the chat says so and goes there.
 * A line that is still the last thing is counted up rather than repeated.
 * Only the order of events decides, so live, a parked chat's replay and
 * saved history all draw the same lines.
 */
function noteAgentFinished(toolId) {
  let line = lastAgentsLine();
  if (!line) {
    line = node('button', 'agents-line');
    line.type = 'button';
    line.dataset.ids = '';
    line.addEventListener('click', () => revealTasks(line.dataset.ids.split(' ').filter(Boolean)));
    appendTurn(MAIN_LANE, line).classList.add('task-card-row');
  }
  const ids = line.dataset.ids.split(' ').filter(Boolean);
  if (!ids.includes(toolId)) ids.push(toolId);
  line.dataset.ids = ids.join(' ');
  const statuses = ids.map((id) => state.tasks.get(id)?.status);
  line.classList.toggle('warn', statuses.some((s) => s === 'failed' || s === 'stopped'));
  const text = node('span', 'agents-line-text');
  text.textContent = `${ids.length} agent${ids.length === 1 ? '' : 's'} finished`;
  const show = node('span', 'agents-line-show');
  show.textContent = 'show';
  line.replaceChildren(icon('check', { size: 13 }), text, document.createTextNode(' · '), show);
}

/**
 * The chat's last "N agents finished" line, if nothing has come after it.
 * Turn footers, review cards and the not-final notice are drawn only live,
 * so they are looked past: saved history must count the same.
 */
function lastAgentsLine() {
  for (let n = dom.messages.lastElementChild; n; n = n.previousElementSibling) {
    if (!n.classList.contains('turn')) continue;
    const child = n.firstElementChild;
    if (child?.classList.contains('agents-line')) return child;
    if (child?.matches('.turn-foot, .auto-review, .agents-pending')) continue;
    return null;
  }
  return null;
}

/**
 * A background subagent's report, which arrives later as a message Claude
 * Code adds to the chat. Its row flips in place; a report whose call has no
 * row (not on screen, as after compaction) shows its findings here instead.
 */
function addTaskResult({ toolId, status, summary, result }) {
  const named = /"([^"]+)"/.exec(summary || '')?.[1];
  const id = (toolId && state.taskCards.has(toolId) && toolId) || (named && taskCardByName(named)) || toolId;
  const outcome = result || status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'stopped';
  finishTask(id, outcome, { description: named });
  const entry = settleTaskCard(id, outcome, result);
  if (!entry) addFindingsCard(named || summary || 'a subagent', outcome, result);
  else if (!inOpenGroup(entry.card.root)) noteAgentFinished(id);
  updateNotFinalMarker();
}

/** Older history: a report whose call has no row, shown where it arrives. */
function addFindingsCard(name, outcome, result) {
  sealStream(MAIN_LANE);
  const box = node('details', `findings-card ${outcome}`);
  box.open = true;
  const head = node('summary');
  head.textContent = `Findings: ${name}`;
  const body = node('div', 'findings-body md');
  body.innerHTML = result ? renderMarkdown(result) : `<p>It ${outcome === 'done' ? 'finished' : outcome}, with no findings.</p>`;
  box.append(head, body);
  appendTurn(MAIN_LANE, box).classList.add('task-card-row');
}

/** A subagent call starts: list it as running, its card now its row. */
function trackTask(toolId, input, card) {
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
  if (card) addAgentRow(toolId, card, input);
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

/** Go to a subagent's row: open the folds around it, open it, and flash it. */
function revealTask(toolId) {
  revealTasks([toolId]);
}

function revealTasks(ids) {
  const cards = ids.map((id) => state.taskCards.get(id)?.card || state.toolIndex.get(id)?.card).filter((c) => c?.root.isConnected);
  if (!cards.length) return;
  for (const card of cards) {
    // Open any folded "Worked" box or step group it sits in, then the row itself.
    for (let el = card.root.parentElement; el; el = el.parentElement) {
      if (!el.classList?.contains('work-body') && !el.classList?.contains('steps-body')) continue;
      el.hidden = false;
      el.parentElement.classList.add('open');
      el.parentElement.querySelector(':scope > .work-head, :scope > .steps-head')?.setAttribute('aria-expanded', 'true');
    }
    card.body.hidden = false;
    card.icon.textContent = '▾';
    card.root.classList.add('flash');
    setTimeout(() => card.root.classList.remove('flash'), 1500);
  }
  cards[0].root.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
