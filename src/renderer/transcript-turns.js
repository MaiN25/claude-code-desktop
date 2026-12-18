'use strict';
/*
 * Turn groups: where a turn's work starts, folding it into one "Worked" row
 * when the turn ends, the turn footer, fold/unfold all, and replaying a
 * stored turn list. Split from transcript.js, whose message and step
 * builders it drives.
 */

function addTurnFooter({ costUsd, durationMs, subtype }) {
  const bits = [];
  if (subtype && subtype !== 'success') bits.push(subtype.replace(/_/g, ' '));
  const took = formatDuration(durationMs);
  if (took) bits.push(took);
  if (typeof costUsd === 'number') bits.push(money(costUsd));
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
  const fold = turnWorkToFold(lane);
  const hasWork = fold.some((n) => n.querySelector('.card, .steps'));
  if (fold.length < 2 || !hasWork) return;
  foldTurnWork(fold, lane.turnItems, durationMs);
}

/**
 * The rows of a finished turn that fold away: everything after its anchor up
 * to the answer, less the outline, "N agents finished" lines and findings
 * cards, footers, open permission cards and your own messages.
 */
function turnWorkToFold(lane) {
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
  return work
    .slice(0, end)
    .filter((n) => !n.classList.contains('turn-outline-row') && !n.classList.contains('task-card-row'))
    .filter((n) => !n.querySelector(':scope > .turn-foot, :scope > .permission:not(.resolved), .bubble-user'));
}

/** Move `fold` into one folded "Worked for 34s" row where its first row was. */
function foldTurnWork(fold, items, durationMs) {
  const turn = node('div', 'turn');
  const box = node('div', 'work');
  const head = node('button', 'work-head');
  const label = node('span', 'work-label');
  const took = formatDuration(durationMs);
  const tools = items.filter((i) => i.name !== 'Thinking').length;
  label.textContent = took ? `Worked for ${took}` : 'Worked';
  const detail = node('span', 'work-detail');
  detail.textContent = tools ? summarizeSteps(items) : `${fold.length} steps`;
  // "· 4 agents done": its subagents, kept current as late ones finish.
  const tally = node('span', 'agent-tally');
  tally.hidden = true;
  const caret = node('span', 'steps-caret', CARET_SVG);
  head.append(label, detail, tally, caret);
  const body = node('div', 'work-body');
  body.hidden = true;
  head.setAttribute('aria-expanded', 'false');
  head.addEventListener('click', () => {
    body.hidden = !body.hidden;
    head.setAttribute('aria-expanded', String(!body.hidden));
    box.classList.toggle('open', !body.hidden);
  });
  fold[0].before(turn);
  body.append(...fold);
  box.append(head, body);
  turn.appendChild(box);
  showAgentTally(tally, box);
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

/**
 * True when a turn, step group or card is open on screen. History arrives
 * folded and finished turns fold themselves, so "collapse all" usually has
 * nothing to close: the ⊟ button then opens everything instead of doing nothing.
 */
function transcriptHasOpenSteps() {
  return [...dom.messages.querySelectorAll('.work-body, .steps-body, .card-body')].some((b) => !b.hidden && b.offsetParent !== null);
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
    else if (turn.role === 'command-output') addCommandOutput(turn.text, laneKey);
    // Notices and compaction cards belong to the main lane, as live.
    else if (turn.role === 'notice' && main) addNotice(turn.text, turn.level || 'info', { replay: true });
    else if (turn.role === 'compact' && main) finishCompactCard(newCompactCard(), turn);
  }
}
