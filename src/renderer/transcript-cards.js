'use strict';
/*
 * One-off cards in the main lane: Claude's questions, its plan, permission
 * requests, notices, nudges and compaction progress. Each card is built here
 * and settled in place once answered. Split from transcript.js.
 */

/* --------------------------- asking you things --------------------------- */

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
  const qTitle = node('div', 'permission-title');
  qTitle.textContent = 'Claude asks';
  card.appendChild(qTitle);
  const answers = {};

  const submit = node('button', 'btn btn-accent btn-sm');
  submit.textContent = 'Send answers';
  const skip = node('button', 'btn btn-sm');
  skip.textContent = 'Skip';
  const refresh = () => {
    submit.disabled = questions.some((q) => !answers[q.question]);
  };
  const blocks = questions.map((q) =>
    questionBlock(q, (answer) => {
      answers[q.question] = answer;
      refresh();
    }),
  );
  card.append(...blocks);

  const actions = node('div', 'permission-actions');
  actions.append(skip, submit);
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
 * One question: its options as buttons (one or several, as it allows) and a
 * free-text "Other…". `onAnswer` gets the answer text after every change.
 */
function questionBlock(q, onAnswer) {
  const block = node('div', 'question');
  block.appendChild(questionHead(q));

  const options = node('div', 'question-options');
  const picked = new Set();
  const other = node('input', 'input question-other');
  other.placeholder = 'Other…';
  const sync = () => {
    const typed = other.value.trim();
    onAnswer([...picked, ...(typed ? [typed] : [])].join(', '));
  };
  for (const opt of q.options || []) {
    const b = questionOption(opt);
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
  return block;
}

/** A question's header chip, when it has one, and its text. */
function questionHead(q) {
  const head = node('div', 'question-head');
  if (q.header) {
    const chip = node('span', 'question-chip');
    chip.textContent = q.header;
    head.appendChild(chip);
  }
  const text = node('span', 'question-text');
  text.textContent = q.question;
  head.appendChild(text);
  return head;
}

/** An option button: its label, and its description under it when it has one. */
function questionOption(opt) {
  const b = node('button', 'question-option');
  const label = node('span', 'question-label');
  label.textContent = opt.label;
  b.appendChild(label);
  if (opt.description) {
    const desc = node('span', 'question-desc');
    desc.textContent = opt.description;
    b.appendChild(desc);
  }
  return b;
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
  note.setAttribute('aria-label', 'What should change');
  note.addEventListener('input', () => {
    keep.textContent = note.value.trim() ? 'Send changes' : 'Keep planning';
  });
  actions.append(keep, approve);
  card.append(title, body, note, actions);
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
    settleCard(card, [actions, note], why ? `Changes sent: ${why}` : 'Keep planning.');
    await respond(requestId, 'deny', {
      message: why ? `Keep planning. The user wants this changed: ${why}` : 'Keep planning; the user is not ready to start.',
    });
  });
}

/* -------------------------- permission requests -------------------------- */

/** A card the app answered for you, e.g. when a mode change covered it. */
function settlePermissionCard(requestId, text) {
  const card = [...document.querySelectorAll('.permission')].find((c) => c.dataset.requestId === requestId);
  settleCard(card, [card?.querySelector('.permission-actions')], text);
}

/** "Claude wants to ..." in plain words; the tool's own name goes in a tooltip. */
function permissionPhrase(toolName, input) {
  const file = () => baseName(input?.file_path || input?.notebook_path || '') || 'a file';
  switch (toolName) {
    case 'Bash': return 'run a command';
    case 'Edit': case 'NotebookEdit': return `edit ${file()}`;
    case 'Write': return `write ${file()}`;
    case 'Read': return `read ${file()}`;
    case 'Glob': case 'Grep': return 'search the files';
    case 'WebFetch': return 'fetch a web page';
    case 'WebSearch': return 'search the web';
    case 'Agent': case 'Task': return 'start a subagent';
    case 'Skill': return 'use a skill';
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
      if (mcp) return `use ${mcp[2].replace(/[_-]+/g, ' ')} from ${mcp[1].replace(/[_-]+/g, ' ')}`;
      return `use ${toolName}`;
    }
  }
}

const RULE_PLACES = {
  session: ['this chat only', 'for this chat'],
  localSettings: ['this folder, just you', 'in this folder\'s .claude/settings.local.json'],
  projectSettings: ['this folder, shared', 'in this folder\'s .claude/settings.json'],
  userSettings: ['all chats', 'in your ~/.claude/settings.json'],
};

/** A Bash rule in words: `echo hi:*` and `echo hi *` both mean commands starting with `echo hi`. */
function bashRuleLabel(content) {
  const prefix = content.match(/^(.*?)(?::\*| \*)$/);
  if (!prefix) return content;
  const cmd = prefix[1].length > 24 ? `${prefix[1].slice(0, 23)}…` : prefix[1];
  return `commands starting with \`${cmd}\``;
}

/**
 * What "Allow always" will save, from the rule Claude Code suggested (or the
 * runner's fallback: this tool, for this chat). `label` is for the button,
 * `saved` for the outcome line, `tip` for the tooltip.
 */
function alwaysAllowInfo(event) {
  const add = (event.suggestions || []).find((x) => x?.type === 'addRules' && x.rules?.length);
  const rule = add?.rules?.[0];
  const dest = add?.destination || 'session';
  const [scope, where] = RULE_PLACES[dest] || ['this chat only', 'for this chat'];
  let what = rule?.toolName === 'Bash' && rule.ruleContent ? bashRuleLabel(rule.ruleContent) : rule?.ruleContent ? rule.ruleContent.replace(/:\*$/, '') : '';
  if (!what) {
    const nouns = { Bash: 'these commands', Edit: 'file edits', NotebookEdit: 'file edits', Write: 'file writes', Read: 'file reads' };
    what = nouns[event.toolName] || event.toolName.replace(/^mcp__.+?__/, '').replace(/[_-]+/g, ' ');
  }
  if (what.length > 40) what = `${what.slice(0, 39)}…`;
  const ruleText = rule ? `${rule.toolName}${rule.ruleContent ? `(${rule.ruleContent})` : ''}` : event.toolName;
  return {
    label: `Always allow ${what}`,
    saved: `Always allowed: ${what}. Saved ${where}.`,
    tip: `Saves the permission rule ${ruleText} for ${scope}. You can remove it under Permissions.`,
  };
}

function addPermissionRequest(event) {
  if (event.toolName === 'AskUserQuestion') return addQuestionCard(event);
  if (event.toolName === 'ExitPlanMode') return addPlanCard(event);
  const { requestId, toolName, input } = event;
  sealStream(MAIN_LANE);
  const card = node('div', 'permission');
  card.dataset.requestId = requestId;
  const title = node('div', 'permission-title');
  title.textContent = `Claude wants to ${permissionPhrase(toolName, input)}`;
  title.title = `Tool: ${toolName}`;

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
  const rule = alwaysAllowInfo(event);
  always.textContent = rule.label;
  always.title = rule.tip;
  const deny = node('button', 'btn btn-sm');
  deny.textContent = 'Deny';
  actions.append(deny, always, allow);

  card.append(title, detail, actions);
  appendTurn(MAIN_LANE, card);
  autoScroll(true);

  const resolve = (decision, label) => {
    const hadFocus = card.contains(document.activeElement);
    settleCard(card, [actions], label);
    if (hadFocus) dom.input.focus(); // the buttons are gone; keep focus somewhere useful
    return respond(requestId, decision);
  };

  // Keyboard: Allow takes focus so Enter approves, and Esc anywhere on the card denies.
  // Focus is left alone when you are mid-sentence in the composer or a dialog is open.
  const typing = document.activeElement === dom.input && dom.input.value.trim() !== '';
  const overlay = !dom.dialog.hidden || document.querySelector('.providers-backdrop') || !dom.menu.hidden;
  if (!typing && !overlay) allow.focus({ preventScroll: true });
  card.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || card.classList.contains('resolved')) return;
    e.preventDefault();
    e.stopPropagation();
    deny.click();
  });

  allow.addEventListener('click', () => resolve('allow', 'Allowed once.'));
  always.addEventListener('click', () => resolve('allow-always', rule.saved));
  deny.addEventListener('click', () => resolve('deny', 'Denied.'));
}

/* --------------------------- notices and nudges --------------------------- */

/** Errors with a known fix get a banner saying what to do, not just the message. */
function bannerForKnownError(text) {
  if (/Failed to authenticate|auth login|login reached its time limit|OAuth token has expired/i.test(text || '')) {
    showBanner('Claude Code needs you to sign in again.', `Open ${IS_MAC ? 'Terminal' : 'a terminal'} and run: claude auth login (then send your message again).`);
  }
}

/** A notice line in the main lane. A replayed one never raises a banner: it is history. */
function addNotice(text, level = 'info', { replay = false } = {}) {
  if (!replay && (level === 'error' || level === 'warn')) bannerForKnownError(text);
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
  // Right-aligned, primary last, like every other card.
  const row = node('div', 'nudge-actions');
  const ordered = [...buttons.filter((b) => !b.accent), ...buttons.filter((b) => b.accent)];
  for (const { label, accent = false, keep = false, run } of ordered) {
    const button = node('button', `btn btn-sm${accent ? ' btn-accent' : ''}`);
    button.textContent = label;
    button.addEventListener('click', () => {
      if (!keep) card.remove();
      run();
    });
    row.appendChild(button);
  }
  card.appendChild(row);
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
  finishCompactCard(running || newCompactCard(), event);
}

/** Settle a compaction card as failed or done; replay draws a done one straight from its stored metadata. */
function finishCompactCard(card, event) {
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
