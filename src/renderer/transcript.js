'use strict';
/*
 * Transcript core: user and assistant messages, streaming, the card shell,
 * step groups and the turn outline. The rest of the transcript builds on
 * these and lives beside it:
 * transcript-turns.js (turn folding, footers, replaying stored turns),
 * transcript-branch.js (queued messages, branch, rewind, edit),
 * transcript-tools.js (tool cards, diffs, review),
 * transcript-agents.js (subsessions and subagent task cards),
 * transcript-cards.js (questions, plans, permissions, notices, compaction),
 * transcript-connectors.js (connector requests, held peer messages).
 */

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

/** "1.2 MB" / "340 KB" for a thumbnail tooltip. */
const imageSizeText = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** The open picture overlay, if any: { close }. */
let imageLightbox = null;

function closeImageLightbox() {
  imageLightbox?.close();
}

/** The picture larger, over the chat; Escape or a click closes it, and every other key is ignored meanwhile. */
function openImageLarge(src, label, opener) {
  if (imageLightbox) return;
  const overlay = node('div', 'image-lightbox');
  overlay.tabIndex = -1;
  const big = document.createElement('img');
  big.src = src;
  big.alt = label;
  overlay.appendChild(big);
  const onKey = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') close();
  };
  const close = () => {
    window.removeEventListener('keydown', onKey, true);
    overlay.remove();
    imageLightbox = null;
    if (opener?.isConnected) opener.focus();
  };
  overlay.addEventListener('click', close);
  window.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  imageLightbox = { close };
  overlay.focus();
}

/**
 * A row of thumbnails for the images on one message. Each is an <img> whose
 * src is a data: URL built from base64 the main process already checked
 * (type and characters, see user-images.js).
 */
function imageRow(images) {
  const row = node('div', 'user-images');
  for (const image of images) {
    const label = `${image.name || 'Pasted image'} · ${imageSizeText(image.bytes)}`;
    if (!image.data) {
      const chip = node('span', 'user-image-missing');
      chip.textContent = 'Image not shown (chat has many images)';
      row.appendChild(chip);
      continue;
    }
    const src = `data:${image.mediaType};base64,${image.data}`;
    const img = document.createElement('img');
    img.className = 'user-image';
    img.alt = image.name || 'Pasted image';
    img.title = label;
    img.tabIndex = 0;
    img.decoding = 'async';
    img.src = src;
    img.addEventListener('click', () => openImageLarge(src, label, img));
    img.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') openImageLarge(src, label, img);
    });
    row.appendChild(img);
  }
  return row;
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
  const hasText = parts.some((p) => p.kind === 'text');
  const images = parts.filter((p) => p.kind === 'image');
  // The pictures and the words are one turn, so Edit, cancel and queueing see one message.
  const withImages = (bubble) => {
    if (!images.length) return bubble;
    const box = node('div', 'user-msg');
    box.append(imageRow(images), bubble);
    return box;
  };
  for (const part of parts) {
    if (part.kind === 'image') {
      if (hasText || part !== images[0]) continue;
      const turn = appendTurn(laneKey, withImages(userBubble(text || `(${images.length} attachment(s))`)));
      if (main && first) addMessageActions(turn, { role: 'user', text, ...meta });
      first = false;
    } else if (part.kind === 'text') {
      const turn = appendTurn(laneKey, withImages(userBubble(part.text)));
      if (main && first) addMessageActions(turn, { role: 'user', text, ...meta });
      first = false;
      images.length = 0;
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

/**
 * Collapsible card shell shared by tool calls, thinking blocks and subsessions.
 * The head is a button, so a control of its own (a subagent's Stop) cannot sit
 * in it: `actions` adds a slot beside the head for those, as `card.actions`.
 */
function makeCard(name, subtitle, { collapsed = true, status = '', actions = false } = {}) {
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

  const card = { root, head, body, statusEl, sub, icon, actions: null, onExpand: null };
  head.addEventListener('click', async () => {
    body.hidden = !body.hidden;
    icon.textContent = body.hidden ? '▸' : '▾';
    if (!body.hidden) {
      if (card.onExpand) await card.onExpand();
      autoScroll();
    }
  });

  root.append(head);
  if (actions) {
    root.classList.add('has-actions');
    card.actions = node('div', 'card-actions');
    root.append(card.actions);
  }
  root.append(body);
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
  // "· 2 of 4 agents running", while the group is folded.
  const tally = node('span', 'agent-tally');
  tally.hidden = true;
  const caret = node('span', 'steps-caret');
  caret.innerHTML = CARET_SVG;
  head.append(summary, tally, caret);
  const body = node('div', 'steps-body');
  root.append(head, body);

  const steps = { root, head, body, summary, tally, items: [] };
  const setOpen = (open) => {
    root.classList.toggle('open', open);
    body.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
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
