'use strict';
/*
 * Tool calls and their results as cards among the steps. File edits open on
 * a diff rather than JSON, with an on-demand review and an automatic one per
 * turn. Split from transcript.js.
 */

/** A git push, by command or by a connector's push tool. */
const isPush = (name, input) => (name === 'Bash' && /\bgit\s+push\b/.test(String(input?.command || ''))) || /^mcp__.+__push$/.test(name);

function addToolUse(toolId, name, input, laneKey) {
  const main = (laneKey || MAIN_LANE) === MAIN_LANE;
  if (!state.replaying && main && isPush(name, input)) state.pendingPush = toolId;
  // A subagent the main chat starts is one row among the steps: no other card.
  const agent = isSubagentTool(name) && main && Boolean(toolId);
  sealStream(laneKey);
  const lane = laneFor(laneKey);
  // The row reads as a verb — "Ran", "Read", "Reply in thread" — with the
  // target beside it. The wire name is kept on the input label, since that is
  // what you need when something looks wrong.
  // File edits open on their diff: red and green lines are what you want to
  // check, not two JSON strings. Everything else keeps its raw input.
  const edits = Diff.editsOf(name, input);
  const card = makeCard(toolVerb(name), summarizeTool(name, input), { status: 'running…', collapsed: !edits, actions: agent });
  if (agent) {
    fillAgentRow(card, name, input);
  } else if (edits) {
    fillEditCard(card, name, input, edits);
  } else {
    const inputLabel = node('div', 'label');
    inputLabel.textContent = `${name} input`;
    card.body.append(inputLabel, toolInputPre(input));
  }

  addStep(laneKey, card.root, name, input);
  lane.toolCards.set(toolId, card);
  state.toolIndex.set(toolId, { card, laneKey: lane.key });
  if (agent) trackTask(toolId, input, card);

  // Writes are the session's outputs.
  if (/^(Write|Edit|NotebookEdit)$/.test(name)) {
    const file = input?.file_path || input?.notebook_path;
    if (file) addOutput(file);
  }
  linkSpawnedSubsession(toolId, name);
  return card;
}

const toolInputPre = (input) => {
  const pre = node('pre');
  pre.textContent = JSON.stringify(input, null, 2);
  return pre;
};

/** An edit's card body: the diff and its +/− count, a review button, the raw input folded away. */
function fillEditCard(card, name, input, edits) {
  const { view, added, removed } = diffView(edits);
  const delta = node('span', 'diff-stat');
  delta.innerHTML = `<span class="add">+${added}</span> <span class="del">−${removed}</span>`;
  card.head.insertBefore(delta, card.statusEl);
  card.body.appendChild(view);
  card.body.appendChild(reviewButton(input?.file_path || input?.notebook_path || '', edits));
  const raw = node('details', 'raw-input');
  const sum = node('summary');
  sum.textContent = `${name} input`;
  raw.append(sum, toolInputPre(input));
  card.body.appendChild(raw);
}

/** Host a subsession in a subagent call's card when its subagent is already known. */
function linkSpawnedSubsession(toolId, name) {
  // A task_started frame may arrive before its tool_use block.
  if (state.pendingTasks.has(toolId)) {
    const info = state.pendingTasks.get(toolId);
    state.pendingTasks.delete(toolId);
    markAsSubsession(toolId, info);
  } else if (isSubagentTool(name)) {
    // Replay: the agent index may already know this call spawned a subsession.
    const match = state.agentIndex.find((a) => a.parentToolUseId === toolId);
    if (match) markAsSubsession(toolId, { description: match.title, agentId: match.agentId });
  }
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
 * `/multireview`: three read-only passes over the folder's working diff, on
 * request only. It shows the price and asks first; a finished review of the
 * same diff is shown again at no charge. `fresh` runs it anew.
 */
async function runMultiReview(args = '') {
  const prep = await bridge.reviewPrepare({ cwd: state.cwd });
  if (!prep.ok) return showResult(prep.error);
  const fresh = /\bfresh\b/i.test(args);
  const est = prep.estimate;
  if (!prep.cached || fresh) {
    const parts = [
      `${prep.source}, ${prep.chars.toLocaleString('en-US')} characters. Three read-only helpers (two Sonnet, one Haiku) `
        + 'check it separately and the results are grouped by agreement.',
      prep.chunks > 1 ? `Too long for one read, so it is split into ${prep.chunks} batches of whole files, reviewed one after another (about ${prep.chunks} times as long).` : '',
      prep.skipped ? `${plural(prep.skipped, 'file')} past the ${prep.maxChunks}-batch limit will not be reviewed.` : '',
      prep.oversized ? `${plural(prep.oversized, 'file')} longer than ${prep.chunkChars.toLocaleString('en-US')} characters will only be read in part.` : '',
      `About ${money(est.usd)} (${money(est.low)} to ${money(est.high)}).`,
    ].filter(Boolean);
    const ok = await askConfirm(`Review ${plural(prep.files.length, 'file')} in three passes?`, parts.join(' '), 'Run review');
    if (!ok) return;
  }
  const card = node('div', 'review auto-review');
  const head = node('div', 'auto-review-head');
  head.textContent = `Reviewing ${plural(prep.files.length, 'file')} in three passes…`;
  card.appendChild(head);
  const progress = multiReviewProgress(prep.passes || []);
  card.appendChild(progress.el);
  appendTurn(MAIN_LANE, card);
  autoScroll();
  const stop = bridge.onReviewProgress((p) => progress.update(p));
  let result;
  try {
    result = await bridge.reviewRun({ profileId: currentProfileId(), cwd: state.cwd, fresh });
  } finally {
    stop();
    progress.finish();
  }
  head.textContent = `Review of ${plural(prep.files.length, 'file')} (${prep.source})`;
  progress.el.remove();
  card.appendChild(multiReviewBody(result));
  autoScroll();
}

/**
 * The live part of a running `/multireview` card: what is happening, one row
 * per pass with its model and state, and a clock. The review runs in the
 * background of the app, so you can keep chatting while it works.
 */
function multiReviewProgress(passes) {
  const el = node('div', 'review-progress');
  const note = node('div', 'review-progress-note');
  note.textContent = 'Three read-only helpers read the diff and search the code for callers, each on its own. '
    + 'Each takes one to three minutes. You can keep chatting; the result appears here.';
  el.appendChild(note);
  const batch = node('div', 'review-progress-note');
  el.appendChild(batch);
  const rows = new Map();
  for (const p of passes) {
    const row = node('div', 'review-pass');
    row.textContent = `… ${p.name} (${p.model}): waiting`;
    el.appendChild(row);
    rows.set(p.id, { row, p });
  }
  const clock = node('div', 'review-cost');
  el.appendChild(clock);
  const started = Date.now();
  const tick = () => { clock.textContent = `${Math.round((Date.now() - started) / 1000)} s elapsed`; };
  tick();
  const timer = setInterval(tick, 1000);
  const secs = (ms) => `${Math.round((ms || 0) / 1000)} s`;
  let lastChunk = 0;
  return {
    el,
    update(ev) {
      const r = rows.get(ev.id);
      if (!r) return;
      if (ev.chunk && ev.chunk !== lastChunk) {
        lastChunk = ev.chunk;
        for (const x of rows.values()) x.row.textContent = `… ${x.p.name} (${x.p.model}): waiting`;
        batch.textContent = ev.chunks > 1 ? `Batch ${ev.chunk} of ${ev.chunks}` : '';
      }
      const who = `${r.p.name} (${r.p.model})`;
      if (ev.state === 'running') r.row.textContent = `⟳ ${who}: reading and searching…`;
      else if (ev.state === 'done') r.row.textContent = `✔ ${who}: ${plural(ev.findings || 0, 'finding')} in ${secs(ev.ms)}${ev.cut ? ' (may be cut short)' : ''}`;
      else r.row.textContent = `✘ ${who}: failed after ${secs(ev.ms)}${ev.error ? ` — ${ev.error}` : ''}`;
    },
    finish() { clearInterval(timer); },
  };
}

/** A finished multi-pass review: the grouped findings and what it cost. */
function multiReviewBody(result) {
  const out = node('div', 'review-body md');
  if (!result.ok) {
    bannerForKnownError(result.error);
    out.textContent = `Review failed: ${result.error}`;
    out.classList.add('error');
    return out;
  }
  out.innerHTML = renderMarkdown(result.text || 'No findings.');
  const cost = node('div', 'review-cost');
  cost.textContent = result.cached
    ? 'Three read-only passes · saved earlier, no charge'
    : `Three read-only passes · ${money(result.costUsd || 0)}`;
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
  if (state.taskCards.has(toolId)) {
    if (/Async agent launched|running in the background/i.test(body)) {
      card.statusEl.title = 'Running in the background';
      return;
    }
    const outcome = isError ? 'failed' : 'done';
    finishTask(toolId, outcome);
    const entry = settleTaskCard(toolId, outcome, body);
    if (!inOpenGroup(entry.card.root)) noteAgentFinished(toolId);
    autoScroll();
    return;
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
