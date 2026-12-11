'use strict';
/* Renderer: chat surface over the Claude Code conversations run in the main process. */

const bridge = window.api;
const { renderMarkdown, escapeHtml } = window.Markdown;
const Groups = window.Groups;
const { toolVerb, summarizeSteps } = window.Steps;
const Diff = window.Diff;

/** Sidebar groupings. A stored mode outside this set falls back to 'recent'. */
const SIDEBAR_MODES = new Set(['recent', 'project', 'group']);

/** Mime type for dragging a chat onto a group; also marks the drag as internal. */
const DRAG_SESSION = 'application/x-ccd-session';

/** Mime type for dragging a group onto another group, which reparents it. */
const DRAG_GROUP = 'application/x-ccd-group';

/** Lane key for the main conversation thread; subsession lanes use a tool_use id. */
const MAIN_LANE = '__main__';

const state = {
  profiles: [],
  profileId: null,
  cwd: null,
  home: '',
  conversationId: null,
  /** Session to resume on the next send, when a history item was opened. */
  pendingResume: null,
  /** True while stored history is being rendered, so step groups start folded. */
  replaying: false,
  /** Chats whose Claude Desktop archive flag has already been honoured once. */
  desktopArchiveSeen: new Set(),
  /** Claude Desktop group ids already brought over, so none is imported twice. */
  desktopGroupsSeen: new Set(),
  activeSessionId: null,
  activeProfileId: null,
  sessions: [],
  filter: '',
  attachments: [],
  busy: false,
  permissionMode: 'default',

  sidebarMode: 'recent',
  collapsedProjects: new Set(),
  collapsedParents: new Set(),
  /** User-made groups: [{ id, name, sessions: [sessionKey] }] */
  groups: [],
  collapsedGroups: new Set(),
  // Keys drawn in the current sidebar render; reset at the start of each pass.
  shownThisPass: new Set(),
  /** Rows the user has opened in Groups mode: `g:<id>`, `p:<root>`, `archived`.
      Tracked as opened rather than collapsed so a fresh profile starts closed. */
  openRows: new Set(),
  /** Whether Archived appears in the list at all. Off unless asked for. */
  showArchived: false,
  /** Session keys the user has archived out of the lists. */
  archived: new Set(),
  /** Session keys pinned to the top of the sidebar. */
  pinned: new Set(),
  /** Model and effort picked in the composer; null leaves it to the CLI's settings. */
  chosenModel: null,
  effort: null,
  /** Models the backend offers, filled once a chat is attached. */
  models: [],
  /** Branches made here: child session key -> the chat it came from. */
  forks: {},
  /** Chats in the compressed archive: [{ key, title, cwd, before, after, ... }]. */
  compressed: [],
  /** Chats still running in the background: conversationId -> parked view. */
  views: new Map(),
  /** True while a parked chat's buffered events are replayed on return. */
  replayingBuffer: false,
  /** Search inside chats: { term, loading, hits, picks } or null. */
  textSearch: null,
  /** Connectors switched off: chat key (or `new`) -> server names. */
  mcpOff: {},
  /** Spend by day: 'YYYY-MM-DD' -> { usd, turns, input, output }. */
  spend: {},
  /** Messages sent while Claude was working, not yet started as a turn. */
  queuedCount: 0,
  /** Whether the context nudge was already shown for this chat. */
  nudged: false,
  /** Last cumulative cost reported, so each turn's footer shows its own share. */
  lastCost: 0,
  /** Signature of the last sidebar render, to skip identical rebuilds. */
  sidebarSig: '',
  /** sessionKey -> { action: 'keep'|'snooze', at } so the prompt stops nagging. */
  archiveDecisions: {},
  /** `${profileId}:${sessionId}` -> child session keys, parent's start order */
  childrenByParent: new Map(),
  /** `${profileId}:${sessionId}` -> parent key */
  parentByChild: new Map(),
  /** `${profileId}:${sessionId}` -> live status of a still-running session */
  liveStatus: new Map(),
  /** `${profileId}:${sessionId}` -> session, for resolving links */
  sessionsByKey: new Map(),
  theme: 'system',

  /** laneKey -> { container, stream, toolCards:Map } */
  lanes: new Map(),
  /** toolId -> { card, laneKey } — lets a subsession attach to the call that spawned it. */
  toolIndex: new Map(),
  /** toolId -> { card, laneKey, agentId, loaded } */
  subsessions: new Map(),
  /** Replayed subagent index: [{ agentId, parentToolUseId, title }] */
  agentIndex: [],
  /** task_started frames seen before their tool_use block arrived. */
  pendingTasks: new Map(),
  /** agentId -> flat fallback card, removed once the agent is linked to its parent. */
  orphanCards: new Map(),

  outputs: [],
  connectors: [],
  bgTasks: [],
  contextUsage: null,
  totalCost: 0,
  model: null,
  toolCount: null,
  env: null,
  keepAwake: false,
};

const el = (id) => document.getElementById(id);
const dom = {
  app: el('app'),
  sidebar: el('sidebar'),
  sessionList: el('session-list'),
  sessionCount: el('session-count'),
  sessionSearch: el('session-search'),
  sidebarModes: el('sidebar-modes'),
  panel: el('panel'),
  sidebarResizer: el('sidebar-resizer'),
  panelResizer: el('panel-resizer'),
  newChat: el('new-chat'),
  refresh: el('refresh-sessions'),
  profileSwitch: el('profile-switch'),
  cwdBtn: el('cwd-btn'),
  cwdText: el('cwd-text'),
  permissionMode: el('permission-mode'),
  themeBtn: el('theme-btn'),
  panelBtn: el('panel-btn'),
  messages: el('messages'),
  emptyState: el('empty-state'),
  banner: el('banner'),
  attachments: el('attachments'),
  input: el('input'),
  sendBtn: el('send-btn'),
  stopBtn: el('stop-btn'),
  attachBtn: el('attach-btn'),
  statusHint: el('status-line'),
  composerModel: el('composer-model'),
  modelSelect: el('model-select'),
  effortSelect: el('effort-select'),
  dropOverlay: el('drop-overlay'),
  newGroup: el('new-group'),
  collapseAll: el('collapse-all'),
  menu: el('menu'),
  dialog: el('dialog'),
  dialogForm: el('dialog-form'),
  dialogTitle: el('dialog-title'),
  dialogBody: el('dialog-body'),
  dialogInput: el('dialog-input'),
  dialogOk: el('dialog-ok'),
  dialogExtra: el('dialog-extra'),
  dialogList: el('dialog-list'),
  dialogListWrap: el('dialog-listwrap'),
  dialogSelected: el('dialog-selected'),
  dialogToggleAll: el('dialog-toggle-all'),
  dialogCancel: el('dialog-cancel'),

  envBackend: el('env-backend'),
  envProject: el('env-project'),
  envParent: el('env-parent'),
  envBranch: el('env-branch'),
  envModel: el('env-model'),
  ctxPct: el('ctx-pct'),
  ctxTokens: el('ctx-tokens'),
  ctxBar: el('ctx-bar'),
  ctxList: el('ctx-list'),
  ctxUntil: el('ctx-until'),
  ctxRefresh: el('ctx-refresh'),
  compactBtn: el('compact-btn'),
  connectors: el('connectors'),
  mcpRefresh: el('mcp-refresh'),
  bgTasks: el('bg-tasks'),
  outputs: el('outputs'),
  keepAwake: el('keep-awake'),
  spend: el('spend'),

  slDot: el('sl-dot'),
  slState: el('sl-state'),
  slModel: el('sl-model'),
  slMeter: el('sl-meter'),
  slCtx: el('sl-ctx'),
  slTools: el('sl-tools'),
  slCost: el('sl-cost'),
  slCwd: el('sl-cwd'),
  slBranch: el('sl-branch'),
};

/* ----------------------------- utilities ----------------------------- */

const tilde = (p) => (p && state.home && p.startsWith(state.home) ? '~' + p.slice(state.home.length) : p || '');

/** Worktrees live under <project>/.claude/worktrees/<name>; group them with their project. */
function projectRootOf(cwd) {
  if (!cwd) return null;
  const i = cwd.indexOf('/.claude/worktrees/');
  return i > -1 ? cwd.slice(0, i) : cwd;
}

function worktreeNameOf(cwd) {
  if (!cwd) return null;
  const i = cwd.indexOf('/.claude/worktrees/');
  return i > -1 ? cwd.slice(i + '/.claude/worktrees/'.length) : null;
}

/** Last two path segments — enough to recognise a folder without the full path. */
function shortPath(p) {
  if (!p) return '—';
  const parts = tilde(p).split('/').filter(Boolean);
  if (parts.length <= 2) return tilde(p);
  return '…/' + parts.slice(-2).join('/');
}

function formatTokens(n) {
  if (typeof n !== 'number' || !isFinite(n)) return '—';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'K';
  return String(n);
}

function relativeTime(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days < 7 ? `${days}d ago` : new Date(ms).toLocaleDateString();
}

function dayGroup(ms) {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= midnight) return 'Today';
  if (ms >= midnight - 86400000) return 'Yesterday';
  if (ms >= midnight - 6 * 86400000) return 'Previous 7 days';
  return new Date(ms).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

/** A one-line gist of a tool call, in the style of the CLI's tool headers. */
function summarizeTool(name, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = (...keys) => keys.map((k) => input[k]).find((v) => typeof v === 'string' && v);
  switch (name) {
    case 'Bash':
      return input.command || '';
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return tilde(input.file_path || input.notebook_path || '');
    case 'Grep':
      return `${input.pattern || ''}${input.path ? ' in ' + tilde(input.path) : ''}`;
    case 'Glob':
      return input.pattern || '';
    case 'WebFetch':
      return input.url || '';
    case 'WebSearch':
      return input.query || '';
    case 'Agent':
    case 'Task':
      return input.description || '';
    case 'Skill':
      return input.skill || '';
    default:
      return pick('command', 'query', 'pattern', 'url', 'path', 'file_path', 'description', 'jql', 'statement') || '';
  }
}

const SUBAGENT_TOOLS = /^(Agent|Task)$/;

function node(tag, className, html) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (html !== undefined) n.innerHTML = html;
  return n;
}

/**
 * Jump to the newest message.
 *
 * `behavior: 'instant'` is not a detail: the transcript sets
 * `scroll-behavior: smooth` for the person's own scrolling, and under that a
 * programmatic scroll animates — each new call restarting the animation, so
 * following a replay of 667 turns crawled and stopped 245,000px short of the
 * end. Smooth stays for wheel and keyboard; our own scrolls land at once.
 */
function scrollToEnd() {
  const box = dom.messages;
  box.scrollTo({ top: box.scrollHeight, behavior: 'instant' });
}

function autoScroll(force = false) {
  const box = dom.messages;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  if (force || nearBottom) scrollToEnd();
}

/**
 * Hold the view at the newest message while the transcript settles.
 *
 * One scroll to the bottom is not enough on a long history: tables, code
 * blocks and fonts lay out after the turns are in the DOM, and every reflow
 * grows the scroll height under a position already set. On a 265,000px
 * transcript that left the view stranded thousands of pixels from the end.
 * Any scrolling of their own ends it immediately.
 */
function pinToBottom(ms = 1200) {
  const box = dom.messages;
  let stop = false;
  const release = () => {
    stop = true;
    for (const event of ['wheel', 'touchstart', 'keydown', 'mousedown']) {
      box.removeEventListener(event, release);
      window.removeEventListener(event, release);
    }
  };
  for (const event of ['wheel', 'touchstart', 'keydown', 'mousedown']) {
    box.addEventListener(event, release, { passive: true });
    window.addEventListener(event, release, { passive: true });
  }
  const deadline = performance.now() + ms;
  const tick = () => {
    if (stop) return;
    scrollToEnd();
    if (performance.now() < deadline) requestAnimationFrame(tick);
    else release();
  };
  requestAnimationFrame(tick);
}

/* ------------------------------- lanes ------------------------------- */

/**
 * A lane is one transcript stream with its own live bubble and tool map: the
 * main thread, or a subsession rendered inside the card that spawned it.
 */
function laneFor(key) {
  const laneKey = key || MAIN_LANE;
  if (state.lanes.has(laneKey)) return state.lanes.get(laneKey);

  let container;
  if (laneKey === MAIN_LANE) {
    container = dom.messages;
  } else {
    // A subsession whose card has not been seen yet still needs somewhere to
    // go, so it gets its own card rather than leaking into the main thread.
    const host = state.subsessions.get(laneKey) || attachSubsessionCard(laneKey, { description: 'Subsession' });
    container = host.laneContainer;
  }
  const lane = { key: laneKey, container, stream: null, toolCards: new Map(), steps: null };
  state.lanes.set(laneKey, lane);
  return lane;
}

function appendTurn(laneKey, child) {
  const lane = laneFor(laneKey);
  if (lane.key === MAIN_LANE) dom.emptyState.hidden = true;
  const turn = node('div', 'turn');
  turn.appendChild(child);
  lane.container.appendChild(turn);
  autoScroll();
  return turn;
}

function clearMessages() {
  dom.messages.innerHTML = '';
  dom.messages.appendChild(dom.emptyState);
  dom.emptyState.hidden = false;
  state.lanes.clear();
  state.toolIndex.clear();
  state.subsessions.clear();
  state.pendingTasks.clear();
  state.orphanCards.clear();
  state.agentIndex = [];
}

/* --------------------------- chat rendering --------------------------- */

// A very long bubble is a wall to scroll past rather than something to read,
// so it is clamped with a way back in. Measured against this history: the body
// of a typical typed message is well under this, while a compaction summary
// alone rendered 7727px tall.
const BUBBLE_CLAMP_CHARS = 1200;

function lineCount(text) {
  const n = text.split('\n').length;
  return `${n} line${n === 1 ? '' : 's'}`;
}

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
  if (lane.turnOpen) lane.turnItems.push({ name, input });
  steps.summary.textContent = summarizeSteps(steps.items);
  return steps;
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

/** Ensure a live assistant bubble exists in this lane. */
function ensureStream(laneKey, kind = 'text') {
  const lane = laneFor(laneKey);
  if (lane.stream && lane.stream.kind === kind) return lane.stream;
  sealStream(laneKey);

  if (kind === 'thinking') {
    const card = makeCard('Thinking', '', { collapsed: true });
    const pre = node('pre');
    card.body.appendChild(pre);
    lane.stream = { kind, raw: '', target: pre, markdown: false, caret: null };
    addStep(laneKey, card.root, 'Thinking', null);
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
    const card = makeCard('Thinking', '', { collapsed: true });
    const pre = node('pre');
    pre.textContent = text;
    card.body.appendChild(pre);
    addStep(laneKey, card.root, 'Thinking', null);
  } else {
    sealSteps(laneKey);
    const bubble = node('div', 'bubble-assistant md', renderMarkdown(text));
    const turn = appendTurn(laneKey, bubble);
    if (main) addMessageActions(turn, { role: 'assistant', text, ...meta });
  }
}

/* ------------------------- fork, rewind and edit ------------------------- */

/**
 * Hover actions under a message. Every one of them branches: the original
 * chat is never cut short or rewritten, so nothing here loses history.
 */
function addMessageActions(turn, meta) {
  if (!turn || turn.querySelector(':scope > .msg-actions')) return;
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
  const r = await bridge.locateMessage({ profileId: state.activeProfileId || state.profileId, sessionId: state.activeSessionId, role: meta.role, text: meta.text });
  return r.ok && r.found ? { ...meta, ...r.found } : null;
}

/**
 * Make the branch and open it. It inherits this chat's model, effort and
 * connectors: the same request prefix is what lets the prompt cache serve
 * the shared history instead of paying to write it again.
 */
async function branchAt(upTo, leg, suffix) {
  const profileId = state.activeProfileId || state.profileId;
  const parentKey = `${profileId}:${state.activeSessionId}`;
  const title = `${currentTitle()} (${suffix})`;
  const r = await bridge.forkSession({ profileId, sessionId: leg || state.activeSessionId, upTo, title });
  if (!r.ok) {
    showBanner(r.error, r.remedy);
    return null;
  }
  const childKey = `${profileId}:${r.sessionId}`;
  state.forks[childKey] = parentKey;
  const off = offSet();
  if (off.size) state.mcpOff[childKey] = [...off];
  bridge.setPrefs({ forks: state.forks, mcpOff: state.mcpOff });
  const cwd = state.cwd;
  state.sidebarSig = '';
  await refreshSessions();
  const session = state.sessionsByKey.get(childKey) || { profileId, sessionId: r.sessionId, cwd, title, lastModified: Date.now() };
  await openSession(session);
  return session;
}

async function forkFrom(meta) {
  const m = await resolveMeta(meta);
  if (!m) return showBanner('Could not find that message in the saved chat yet.', 'Wait for the reply to finish, then try again.');
  // Forking at your message means "before it": the branch ends with the reply you answered.
  const upTo = m.role === 'user' ? m.parentUuid : m.uuid;
  if (m.role === 'user' && !upTo) return newChat({ keepFolder: true, notice: 'That was the first message, so the fork starts empty.' });
  await branchAt(upTo, m.leg, 'fork');
}

function editMessage(turn, meta) {
  if (state.busy) return showBanner('Wait for the reply to finish before editing.', 'Or stop it with ⌘.');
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
  if (state.busy) return showBanner('Wait for the reply to finish, or stop it with ⌘., before rewinding.');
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
      ? `A new branch starts just before it, with your message back in the box. Files can also go back: ${files} file${files === 1 ? '' : 's'} changed since (+${preview.insertions || 0} −${preview.deletions || 0}).`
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

function addToolUse(toolId, name, input, laneKey) {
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
    const lines = edit.whole ? [] : Diff.lineDiff(edit.before, edit.after);
    // A whole-file Write is all additions; there is no "before" to compare.
    const shown = edit.whole
      ? String(edit.after).split('\n').map((text) => ({ type: 'add', text }))
      : Diff.withContext(lines, 3);
    const s = Diff.stats(edit.whole ? shown : lines);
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

/** Unified-diff text for a sub-agent: '+', '-' and ' ' lines, gaps as '@@'. */
function diffText(edits) {
  return edits
    .map((edit) => {
      const lines = edit.whole
        ? String(edit.after).split('\n').map((text) => ({ type: 'add', text }))
        : Diff.withContext(Diff.lineDiff(edit.before, edit.after), 3);
      return lines
        .map((l) => (l.type === 'gap' ? '@@' : `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`))
        .join('\n');
    })
    .join('\n@@\n');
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
  button.title = 'A read-only Sonnet sub-agent checks this change and nearby code. Costs a few cents.';
  button.addEventListener('click', async (e) => {
    e.stopPropagation();
    button.disabled = true;
    button.textContent = 'Reviewing…';
    const result = await bridge.reviewDiff({
      profileId: state.activeProfileId || state.profileId,
      cwd: state.cwd,
      filePath,
      diff: diffText(edits),
    });
    button.remove();
    const out = node('div', 'review-body md');
    if (!result.ok) bannerForKnownError(result.error);
    if (!result.ok) {
      out.textContent = `Review failed: ${result.error}`;
      out.classList.add('error');
    } else {
      out.innerHTML = renderMarkdown(result.text || 'No findings.');
      const cost = node('div', 'review-cost');
      cost.textContent = `Reviewed by a Sonnet sub-agent · ${money(result.costUsd || 0)}`;
      out.appendChild(cost);
      recordSpend(result.costUsd);
      renderSpend();
    }
    wrap.appendChild(out);
    autoScroll();
  });
  wrap.appendChild(button);
  return wrap;
}

function diffLine(line) {
  if (line.type === 'gap') {
    const gap = node('div', 'diff-gap');
    gap.textContent = `⋯ ${line.count} unchanged line${line.count === 1 ? '' : 's'}`;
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
  card.root.classList.add('subsession');
  const badge = node('span', 'subsession-badge');
  badge.textContent = subagentType || (spawnDepth > 1 ? `nested ×${spawnDepth}` : 'subsession');
  card.head.insertBefore(badge, card.statusEl);
  if (description) card.sub.textContent = description;

  const laneContainer = node('div', 'lane');
  card.body.appendChild(laneContainer);

  const host = { card, laneKey, laneContainer, agentId: agentId || null, loaded: false };
  state.subsessions.set(toolId, host);

  // Stored subsessions are fetched only when opened.
  card.onExpand = () => loadSubsession(toolId);
  return host;
}

/** Fallback host for a subsession whose spawning card was never seen. */
function attachSubsessionCard(toolId, { description, subagentType, agentId } = {}) {
  const card = makeCard('Subsession', description || '', { collapsed: false });
  card.root.classList.add('subsession');
  const badge = node('span', 'subsession-badge');
  badge.textContent = subagentType || 'subsession';
  card.head.insertBefore(badge, card.statusEl);
  const laneContainer = node('div', 'lane');
  card.body.appendChild(laneContainer);
  appendTurn(MAIN_LANE, card.root);

  const host = { card, laneKey: MAIN_LANE, laneContainer, agentId: agentId || null, loaded: false };
  state.subsessions.set(toolId, host);
  state.toolIndex.set(toolId, { card, laneKey: MAIN_LANE });
  card.onExpand = () => loadSubsession(toolId);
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
    profileId: state.activeProfileId || state.profileId,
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

  // Render into a lane bound to this container.
  state.lanes.set(toolId, { key: toolId, container: host.laneContainer, stream: null, toolCards: new Map() });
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
    card.root.classList.add('subsession');
    const badge = node('span', 'subsession-badge');
    badge.textContent = 'nested';
    card.head.insertBefore(badge, card.statusEl);
    const laneContainer = node('div', 'lane');
    card.body.appendChild(laneContainer);

    const key = `orphan:${agent.agentId}`;
    state.subsessions.set(key, { card, laneKey: MAIN_LANE, laneContainer, agentId: agent.agentId, loaded: false });
    card.onExpand = () => loadSubsession(key);
    const turn = appendTurn(MAIN_LANE, card.root);
    state.orphanCards.set(agent.agentId, { card, turn });
  }
}

/* --------------------------- misc chat parts --------------------------- */

const respond = (requestId, decision, extra = {}) =>
  bridge.respondToPermission({ conversationId: state.conversationId, requestId, decision, ...extra });

/** Replace a card's controls with a one-line outcome. */
function settleCard(card, controls, label) {
  controls.forEach((c) => c.remove());
  card.classList.add('resolved');
  const outcome = node('div', 'permission-outcome');
  outcome.textContent = label;
  card.appendChild(outcome);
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

function addPermissionRequest(event) {
  if (event.toolName === 'AskUserQuestion') return addQuestionCard(event);
  if (event.toolName === 'ExitPlanMode') return addPlanCard(event);
  const { requestId, toolName, input } = event;
  sealStream(MAIN_LANE);
  const card = node('div', 'permission');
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

  const resolve = async (decision, label) => {
    actions.remove();
    card.classList.add('resolved');
    const outcome = node('div', 'permission-outcome');
    outcome.textContent = label;
    card.appendChild(outcome);
    await bridge.respondToPermission({ conversationId: state.conversationId, requestId, decision });
  };

  allow.addEventListener('click', () => resolve('allow', 'Allowed once.'));
  always.addEventListener('click', () => resolve('allow-always', 'Allowed for this session.'));
  deny.addEventListener('click', () => resolve('deny', 'Denied.'));
}

/** Errors with a known fix get a banner saying what to do, not just the message. */
function bannerForKnownError(text) {
  if (/Failed to authenticate|auth login|login reached its time limit|OAuth token has expired/i.test(text || '')) {
    showBanner('Claude Code needs you to sign in again.', 'Open Terminal and run: claude auth login (then send your message again).');
  }
}

function addNotice(text, level = 'info') {
  if (level === 'error' || level === 'warn') bannerForKnownError(text);
  sealStream(MAIN_LANE);
  const notice = node('div', `notice ${level}`);
  notice.textContent = text;
  appendTurn(MAIN_LANE, notice);
}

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
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || ms < 1000) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

function finishTurnGroup(laneKey, durationMs) {
  const lane = state.lanes.get(laneKey);
  if (!lane?.turnOpen) return;
  lane.turnOpen = false;
  sealSteps(laneKey);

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

function renderStoredTurns(turns, laneKey) {
  const main = laneKey === MAIN_LANE;
  for (const turn of turns) {
    if (turn.role === 'user') {
      if (main) finishTurnGroup(laneKey);
      addUserMessage(turn.text, laneKey, turn.parts, { uuid: turn.uuid, parentUuid: turn.parentUuid, leg: turn.leg });
      if (main) startTurnGroup(laneKey);
    } else if (turn.role === 'assistant') addAssistantText(turn.text, laneKey, 'text', { uuid: turn.uuid, leg: turn.leg });
    else if (turn.role === 'thinking') addAssistantText(turn.text, laneKey, 'thinking');
    else if (turn.role === 'tool-use') addToolUse(turn.toolId, turn.name, turn.input, laneKey);
    else if (turn.role === 'tool-result') addToolResult(turn.toolId, turn.text, turn.isError, laneKey);
  }
}

/* --------------------------- dialog and menu --------------------------- */

/**
 * Electron has no `window.prompt`, so naming and confirming go through this.
 * Resolves to the entered string, `true` for a bare confirm, or null on cancel.
 */
function openDialog({ title, body = '', value = null, okLabel = 'Save', danger = false, items = null, extraLabel = null }) {
  const wantsInput = value !== null;
  dom.dialogTitle.textContent = title;
  dom.dialogBody.textContent = body;
  dom.dialogBody.hidden = !body;
  dom.dialogInput.hidden = !wantsInput;
  dom.dialogInput.value = wantsInput ? value : '';
  dom.dialogListWrap.hidden = !items;
  dom.dialogList.innerHTML = '';
  if (items) {
    for (const item of items) {
      const row = node('label', 'dialog-item');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = item.checked !== false;
      box.value = item.key;
      const text = node('span', 'dialog-item-text');
      const label = node('span', 'dialog-item-label');
      label.textContent = item.label;
      text.appendChild(label);
      if (item.sub) {
        const sub = node('span', 'dialog-item-sub');
        sub.textContent = item.sub;
        text.appendChild(sub);
      }
      row.append(box, text);
      dom.dialogList.appendChild(row);
    }
  }
  dom.dialogExtra.hidden = !extraLabel;
  dom.dialogExtra.textContent = extraLabel || '';
  dom.dialogOk.textContent = okLabel;
  dom.dialogOk.classList.toggle('btn-danger', danger);
  dom.dialogOk.classList.toggle('btn-accent', !danger);
  dom.dialog.hidden = false;
  if (wantsInput) {
    dom.dialogInput.focus();
    dom.dialogInput.select();
  } else {
    dom.dialogOk.focus();
  }

  const boxes = () => [...dom.dialogList.querySelectorAll('input')];
  const syncCount = () => {
    if (!items) return;
    const all = boxes();
    const on = all.filter((b) => b.checked).length;
    dom.dialogSelected.textContent = `${on} of ${all.length} selected`;
    dom.dialogToggleAll.textContent = on === all.length ? 'Select none' : 'Select all';
    dom.dialogOk.disabled = on === 0 && !extraLabel;
  };
  syncCount();

  return new Promise((resolve) => {
    const onToggleAll = () => {
      const all = boxes();
      const target = all.some((b) => !b.checked);
      for (const b of all) b.checked = target;
      syncCount();
    };
    const close = (result) => {
      dom.dialog.hidden = true;
      dom.dialogOk.disabled = false;
      dom.dialogList.removeEventListener('change', syncCount);
      dom.dialogToggleAll.removeEventListener('click', onToggleAll);
      dom.dialogForm.removeEventListener('submit', onSubmit);
      dom.dialogExtra.removeEventListener('click', onExtra);
      dom.dialogCancel.removeEventListener('click', onCancel);
      dom.dialog.removeEventListener('mousedown', onBackdrop);
      document.removeEventListener('keydown', onKey, true);
      resolve(result);
    };
    const checked = () => [...dom.dialogList.querySelectorAll('input:checked')].map((b) => b.value);
    const onSubmit = (e) => {
      e.preventDefault();
      if (items) return close({ action: 'ok', keys: checked() });
      if (!wantsInput) return close(true);
      const text = dom.dialogInput.value.trim();
      if (text) close(text);
    };
    const onExtra = () => close({ action: 'extra', keys: checked() });
    const onCancel = () => close(null);
    const onBackdrop = (e) => {
      if (e.target === dom.dialog) close(null);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(null);
      }
    };
    dom.dialogList.addEventListener('change', syncCount);
    dom.dialogToggleAll.addEventListener('click', onToggleAll);
    dom.dialogForm.addEventListener('submit', onSubmit);
    dom.dialogExtra.addEventListener('click', onExtra);
    dom.dialogCancel.addEventListener('click', onCancel);
    dom.dialog.addEventListener('mousedown', onBackdrop);
    document.addEventListener('keydown', onKey, true);
  });
}

const askName = (title, value, okLabel = 'Save') => openDialog({ title, value, okLabel });
const askConfirm = (title, body, okLabel = 'Delete') =>
  openDialog({ title, body, okLabel, danger: true });

/** Pop a menu next to `anchor`. Items: {label, action, danger} | {heading} | 'sep'. */
function openMenu(anchor, items) {
  closeMenu();
  dom.menu.innerHTML = '';
  for (const item of items) {
    if (item === 'sep') {
      dom.menu.appendChild(node('div', 'menu-sep'));
      continue;
    }
    if (item.heading) {
      const head = node('div', 'menu-heading');
      head.textContent = item.heading;
      dom.menu.appendChild(head);
      continue;
    }
    const button = node('button', `menu-item${item.danger ? ' danger' : ''}`);
    button.textContent = item.label;
    if (item.hint) {
      const hint = node('span', 'menu-hint');
      hint.textContent = item.hint;
      button.appendChild(hint);
    }
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMenu();
      item.action();
    });
    dom.menu.appendChild(button);
  }

  dom.menu.hidden = false;
  // Measure, then keep the menu inside the window.
  const box = anchor.getBoundingClientRect();
  const menu = dom.menu.getBoundingClientRect();
  const left = Math.min(box.left, window.innerWidth - menu.width - 8);
  const below = box.bottom + 4;
  const top = below + menu.height > window.innerHeight ? Math.max(8, box.top - menu.height - 4) : below;
  dom.menu.style.left = `${Math.max(8, left)}px`;
  dom.menu.style.top = `${top}px`;
}

function closeMenu() {
  dom.menu.hidden = true;
}

/* ------------------------------ sidebar ------------------------------ */

const sessionKey = (session) => `${session.profileId}:${session.sessionId}`;

/** Child sessions of a session, in the order the parent started them. */
function childrenOf(session, exclude, within) {
  const keys = state.childrenByParent.get(sessionKey(session));
  if (!keys) return [];
  return keys
    .filter((k) => (!exclude || !exclude.has(k)) && (!within || within.has(k)))
    .map((k) => state.sessionsByKey.get(k))
    .filter(Boolean);
}

/* ------------------------------- groups ------------------------------- */

const saveGroups = () => bridge.setPrefs({ groups: state.groups });

/** The group a session belongs to, or null. A session is in at most one. */
const groupOf = (key) => state.groups.find((g) => g.sessions.includes(key)) || null;

/** Every key claimed by any group, for pruning the ungrouped tree. */
const groupedKeys = () => new Set(state.groups.flatMap((g) => g.sessions));

const groupById = (id) => Groups.byId(state.groups, id);

/** Direct subgroups, in the order they were made. */
const childGroups = (parentId) => Groups.childGroups(state.groups, parentId);

/** "Payouts / Reviews" — used wherever a group needs to be named unambiguously. */
const groupPath = (group) => Groups.groupPath(state.groups, group);

/** True when `maybe` is `group` or sits anywhere beneath it. */
const inSubtree = (maybe, group) => Groups.inSubtree(state.groups, maybe, group);

/** Chats filed into a group or anywhere beneath it. */
const subtreeKeys = (group) => Groups.subtreeKeys(state.groups, group);

const normalizeGroups = (groups) => Groups.normalizeGroups(groups);

async function createGroup({ parentId = null, withKey = null } = {}) {
  const parent = parentId ? groupById(parentId) : null;
  const name = await askName(parent ? `New subgroup in "${parent.name}"` : 'New group', '', 'Create');
  if (!name) return;
  const group = {
    id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    parentId: parent ? parent.id : null,
    sessions: withKey ? [withKey] : [],
  };
  if (withKey) removeFromGroups(withKey, { save: false });
  state.groups.push(group);
  if (parent) state.collapsedGroups.delete(parent.id);
  await saveGroups();
  if (state.sidebarMode !== 'group') {
    state.sidebarMode = 'group';
    bridge.setPrefs({ sidebarMode: 'group' });
  }
  renderSessions();
}

async function renameGroup(group) {
  const name = await askName('Rename group', group.name, 'Rename');
  if (!name) return;
  group.name = name;
  await saveGroups();
  renderSessions();
}

/** Reparent a group. Refuses its own subtree, which would orphan the branch. */
async function moveGroup(group, parentId) {
  const parent = parentId ? groupById(parentId) : null;
  if (parent && inSubtree(parent, group)) return;
  group.parentId = parent ? parent.id : null;
  if (parent) state.collapsedGroups.delete(parent.id);
  await saveGroups();
  renderSessions();
}

/**
 * Deleting a group never deletes chats, and never silently deletes subgroups:
 * the subgroups move up to take its place.
 */
async function deleteGroup(group) {
  const subs = childGroups(group.id);
  const filed = group.sessions.length;
  const parent = groupById(group.parentId);
  const notes = [
    filed ? `${filed} chat${filed === 1 ? '' : 's'} will be ungrouped` : null,
    subs.length
      ? `${subs.length} subgroup${subs.length === 1 ? '' : 's'} will move ${parent ? `into "${parent.name}"` : 'to the top level'}`
      : null,
  ].filter(Boolean);
  const ok = await askConfirm(
    `Delete the group "${group.name}"?`,
    notes.length ? `${notes.join(', ')}. No chat is deleted.` : 'No chat is deleted.',
    'Delete group',
  );
  if (!ok) return;
  for (const sub of subs) sub.parentId = group.parentId || null;
  state.groups = state.groups.filter((g) => g !== group);
  state.collapsedGroups.delete(group.id);
  await saveGroups();
  renderSessions();
}

/** A session lives in one group, so adding removes it from any other. */
function removeFromGroups(key, { save = true } = {}) {
  for (const group of state.groups) {
    const at = group.sessions.indexOf(key);
    if (at !== -1) group.sessions.splice(at, 1);
  }
  if (save) saveGroups();
}

/**
 * Make a real group out of a folder row.
 *
 * A folder row is derived from each chat's `cwd`, not something the person
 * made, so it has no group to hang a subgroup off. Turning it into a group
 * once gives it everything a group has — subgroups, renaming, dragging — and
 * keeps the name and the chats it already showed.
 */
async function groupFromProject(project) {
  const name = await askName('New group from this folder', project.name, 'Create');
  if (!name) return;
  const keys = project.sessions.map(sessionKey);
  const group = {
    id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    parentId: null,
    sessions: keys,
  };
  for (const key of keys) removeFromGroups(key, { save: false });
  state.groups.push(group);
  state.collapsedGroups.delete(group.id);
  setOpen(`g:${group.id}`, true);
  await saveGroups();
  renderSessions();
}

/**
 * Bring over the groups made in Claude Desktop.
 *
 * Desktop keeps them in its own config file rather than in the session store,
 * which is why they did not follow the chats here. Each is imported once and
 * remembered by its Desktop id, so a group deleted here is not recreated on
 * the next launch. Purely additive: a chat already in a group of this app's
 * own is left where it is.
 */
async function importDesktopGroups() {
  const result = await bridge.desktopGroups();
  if (!result?.ok || !result.groups.length) return;

  const byId = new Map();
  for (const session of state.sessions) byId.set(session.sessionId, sessionKey(session));

  // A Desktop group with the same name as one made here is the same group:
  // fold the imported copy into it instead of showing the name twice.
  const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
  // Claude Desktop can itself hold two groups with one name (one per
  // workspace), so every same-named group at the same level becomes one here,
  // fed by all of its Desktop sources. A group made here is the one kept.
  const desktopIdsOf = (g) => [...new Set([...(g.desktopIds || []), ...(g.fromDesktop ? [g.fromDesktop] : [])])];
  let merged = 0;
  for (const group of [...state.groups]) {
    if (!state.groups.includes(group)) continue;
    const twins = state.groups.filter((g) => (g.parentId || null) === (group.parentId || null) && sameName(g.name, group.name));
    if (twins.length < 2) continue;
    const keep = twins.find((g) => !g.fromDesktop) || twins[0];
    const ids = new Set(desktopIdsOf(keep));
    for (const twin of twins) {
      if (twin === keep) continue;
      for (const key of twin.sessions) if (!keep.sessions.includes(key)) keep.sessions.push(key);
      for (const child of state.groups) if (child.parentId === twin.id) child.parentId = keep.id;
      for (const id of desktopIdsOf(twin)) ids.add(id);
      state.groups = state.groups.filter((g) => g !== twin);
      merged += 1;
    }
    keep.desktopIds = [...ids];
    keep.fromDesktop = keep.desktopIds[0] || null;
  }

  const taken = new Set(state.groups.flatMap((g) => g.sessions));

  let added = 0;
  let toppedUp = merged;
  for (const incoming of result.groups) {
    // Only chats this app can currently see can be placed, and the listing is
    // capped, so a member can be missing on one launch and present on the
    // next. An already-imported group is therefore topped up rather than
    // treated as finished.
    const keys = incoming.sessionIds
      .map((id) => byId.get(id))
      .filter((key) => key && !taken.has(key));
    let mine = state.groups.find((g) => desktopIdsOf(g).includes(incoming.id));
    if (!mine) {
      mine = state.groups.find((g) => !g.parentId && sameName(g.name, incoming.name)) || null;
      if (mine) {
        mine.desktopIds = [...desktopIdsOf(mine), incoming.id];
        mine.fromDesktop = mine.desktopIds[0];
        state.desktopGroupsSeen.add(incoming.id);
        toppedUp += 1; // the link itself is worth saving
      }
    }

    if (mine) {
      const fresh = keys.filter((key) => !mine.sessions.includes(key));
      if (!fresh.length) continue;
      mine.sessions.push(...fresh);
      for (const key of fresh) taken.add(key);
      toppedUp += fresh.length;
      continue;
    }
    // Seen before but gone: the group was deleted here, so leave it deleted.
    if (state.desktopGroupsSeen.has(incoming.id)) continue;
    state.desktopGroupsSeen.add(incoming.id);
    if (!keys.length) continue;
    state.groups.push({
      id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: incoming.name,
      parentId: null,
      sessions: keys,
      fromDesktop: incoming.id,
    });
    for (const key of keys) taken.add(key);
    added += 1;
  }

  await bridge.setPrefs({ desktopGroupsSeen: [...state.desktopGroupsSeen] });
  if (!added && !toppedUp) return;
  await saveGroups();
  renderSessions();
  if (added) {
    showBanner(
      `Brought ${added} group${added === 1 ? '' : 's'} over from Claude Desktop.`,
      'They are in the Groups view.',
    );
  }
}

function projectMenuItems(project) {
  const items = [
    {
      label: `New group from this folder (${project.sessions.length} chats)`,
      action: () => groupFromProject(project),
    },
    { label: 'New group…', action: () => createGroup({}) },
  ];
  const targets = groupTargets({});
  if (targets.length) {
    items.push('sep', { heading: 'Move these chats to' });
    for (const target of targets) {
      items.push({
        label: groupPath(target),
        action: async () => {
          for (const session of project.sessions) {
            removeFromGroups(sessionKey(session), { save: false });
            if (!target.sessions.includes(sessionKey(session))) target.sessions.push(sessionKey(session));
          }
          await saveGroups();
          renderSessions();
        },
      });
    }
  }
  return items;
}

async function addToGroup(group, key) {
  if (group.sessions.includes(key)) return;
  removeFromGroups(key, { save: false });
  group.sessions.push(key);
  await saveGroups();
  renderSessions();
}

async function ungroup(key) {
  removeFromGroups(key, { save: false });
  await saveGroups();
  renderSessions();
}


/* ------------------------------ rendering ------------------------------ */

function sessionItem(session, { showProject = true, childCount = 0 } = {}) {
  const item = node('button', 'session-item');
  item.dataset.sessionKey = sessionKey(session);
  item.draggable = true;
  if (session.sessionId === state.activeSessionId) item.classList.add('active');
  if (childCount) item.classList.add('is-parent');

  const title = node('span', 'session-title');
  title.textContent = session.title;

  const meta = node('span', 'session-meta');
  const pill = node('span', `pill ${session.profileId}`);
  pill.textContent = providerBadge(session.profileId);
  meta.appendChild(pill);

  const status = state.liveStatus.get(sessionKey(session));
  if (status) {
    const dot = node('span', `live-dot ${status === 'working' ? 'working' : ''}`);
    dot.title = `live (${status})`;
    meta.appendChild(dot);
  }

  const where = node('span', 'session-cwd');
  // `HEAD` is what a detached checkout records, not a branch name anyone can
  // read, and it accounts for about half the history here. Show nothing rather
  // than spend the row's one meta slot saying "no branch".
  const branch = session.gitBranch && session.gitBranch !== 'HEAD' ? session.gitBranch : '';
  where.textContent = showProject ? shortPath(session.cwd) : branch;
  meta.appendChild(where);

  const when = node('span');
  when.textContent = relativeTime(session.lastModified);
  meta.appendChild(when);

  // A chat that compacted or resumed owns several transcripts. It is one row,
  // but say so rather than quietly dropping the other legs.
  if (session.legs > 1) {
    const badge = node('span', 'leg-count');
    badge.textContent = `${session.legs}×`;
    badge.title = `One chat across ${session.legs} sessions (compacted or resumed)`;
    meta.appendChild(badge);
  }

  if (childCount) {
    const badge = node('span', 'child-count');
    badge.textContent = String(childCount);
    badge.title = `${childCount} session${childCount === 1 ? '' : 's'} started from this one`;
    meta.appendChild(badge);
  }

  item.append(title);
  if (session.aiSummary) {
    const summary = node('span', 'session-summary');
    summary.textContent = session.aiSummary;
    item.appendChild(summary);
  }
  item.appendChild(meta);
  const group = groupOf(sessionKey(session));
  item.title = [
    session.title,
    tilde(session.cwd),
    providerLabel(session.profileId),
    group ? `group: ${group.name}` : null,
    session.aiSummary || null,
    session.legs > 1 ? `one chat across ${session.legs} sessions` : null,
    childCount ? `${childCount} linked session${childCount === 1 ? '' : 's'}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  item.addEventListener('click', () => openSession(session));
  item.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(DRAG_SESSION, sessionKey(session));
    e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
  });
  item.addEventListener('dragend', () => item.classList.remove('dragging'));
  return item;
}

/** Per-chat `···` menu: grouping first, then rename and delete. */
function sessionMenuItems(session) {
  const key = sessionKey(session);
  const current = groupOf(key);
  const pinned = state.pinned.has(key);
  const items = [
    { label: pinned ? 'Unpin' : 'Pin to top', action: () => setPinned(key, !pinned) },
    'sep',
    { heading: 'Add to group' },
  ];
  for (const group of groupTargets()) {
    if (group === current) continue;
    items.push({ label: groupPath(group), action: () => addToGroup(group, key) });
  }
  items.push({ label: 'New group\u2026', action: () => createGroup({ withKey: key }) });
  if (current) {
    items.push({
      label: `New subgroup in "${current.name}"\u2026`,
      action: () => createGroup({ parentId: current.id, withKey: key }),
    });
  }
  if (current) items.push({ label: `Remove from "${current.name}"`, action: () => ungroup(key) });
  items.push('sep');
  const archived = state.archived.has(key);
  items.push({
    label: archived ? 'Unarchive chat' : 'Archive chat',
    action: () => setArchived([key], !archived),
  });
  items.push({
    label: 'Done (archive and compress)…',
    action: () => markDone([session]),
  });
  items.push({
    label: session.aiSummary ? 'Refresh summary' : 'Summarize chat',
    action: async () => {
      const result = await bridge.summarizeChat({ profileId: session.profileId, sessionId: session.sessionId });
      if (!result.ok) return showBanner(result.error, result.remedy);
      session.aiSummary = result.summary;
      recordSpend(result.costUsd);
      renderSpend();
      state.sidebarSig = '';
      renderSessions();
    },
  });
  items.push({
    label: 'Rename chat…',
    action: async () => {
      const title = await askName('Rename chat', session.title, 'Rename');
      if (!title) return;
      const result = await bridge.renameSession({ profileId: session.profileId, sessionId: session.sessionId, title });
      if (!result.ok) return showBanner(result.error, result.remedy);
      session.title = title;
      renderSessions();
    },
  });
  items.push({
    label: 'Delete chat',
    danger: true,
    action: async () => {
      const ok = await askConfirm('Delete this chat?', session.title, 'Delete chat');
      if (!ok) return;
      const result = await bridge.deleteSession({ profileId: session.profileId, sessionId: session.sessionId });
      if (!result.ok) return showBanner(result.error, result.remedy);
      removeFromGroups(key);
      refreshSessions();
    },
  });
  return items;
}

/**
 * One row: caret, the chat itself, and its menu. `nest` false renders it as a
 * leaf even when it has children, which is what search results want.
 */
function renderSessionNode(session, container, { showProject = true, nest = true, exclude = null, within = null } = {}) {
  const children = nest ? childrenOf(session, exclude, within) : [];
  const key = sessionKey(session);
  // One row per chat per pass, whatever the data says. A chat belongs in one
  // place in the list, and the first place to claim it keeps it: groups are
  // drawn before folder rows, so a filed chat shows under its group. Without
  // this the same chat could be drawn by two different branches — the defect
  // this guards is cheap to reintroduce and hard to see in a long sidebar.
  if (state.shownThisPass.has(key)) return;
  state.shownThisPass.add(key);
  const collapsed = state.collapsedParents.has(key);

  const row = node('div', 'session-row');
  const caret = node('button', `session-caret${children.length ? '' : ' leaf'}`);
  caret.textContent = children.length ? (collapsed ? '▸' : '▾') : '·';
  if (children.length) caret.title = collapsed ? 'Show linked sessions' : 'Hide linked sessions';

  const menuBtn = node('button', 'row-menu');
  menuBtn.textContent = '⋯';
  menuBtn.title = 'Chat options';
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(menuBtn, sessionMenuItems(session));
  });

  // The `⋯` button only appears on hover, so a right-click anywhere on the row
  // opens the same menu — that is where people look for Rename.
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(menuBtn, sessionMenuItems(session));
  });

  row.append(caret, sessionItem(session, { showProject, childCount: children.length }), menuBtn);
  container.appendChild(row);

  if (!children.length) return;

  const kids = node('div', 'session-children');
  kids.hidden = collapsed;
  for (const child of children) renderSessionNode(child, kids, { showProject: false, exclude, within });
  container.appendChild(kids);

  caret.addEventListener('click', (e) => {
    e.stopPropagation();
    const nowCollapsed = !kids.hidden;
    kids.hidden = nowCollapsed;
    caret.textContent = nowCollapsed ? '▸' : '▾';
    caret.title = nowCollapsed ? 'Show linked sessions' : 'Hide linked sessions';
    if (nowCollapsed) state.collapsedParents.add(key);
    else state.collapsedParents.delete(key);
    bridge.setPrefs({ collapsedParents: [...state.collapsedParents] });
  });
}

/**
 * Children are shown under their parent, so they are not also top-level — but
 * only when that parent is itself in this view. A chat whose parent lives in
 * another project would otherwise be filtered out of both places and disappear.
 */
function rootsWithin(list) {
  const present = new Set(list.map(sessionKey));
  return list.filter((s) => {
    const parent = state.parentByChild.get(sessionKey(s));
    return !parent || !present.has(parent);
  });
}
const topLevel = (list) => rootsWithin(list);

/** A small uppercase section label, shared by Pinned and the date buckets. */
function sectionHeader(label) {
  const header = node('div', 'session-group');
  header.textContent = label;
  dom.sessionList.appendChild(header);
  return header;
}

const isPinned = (session) => state.pinned.has(sessionKey(session));

async function setPinned(key, pinned) {
  if (pinned) state.pinned.add(key);
  else state.pinned.delete(key);
  await bridge.setPrefs({ pinned: [...state.pinned] });
  renderSessions();
}

/**
 * The default sidebar, laid out the way Claude Desktop's is: Pinned first, then
 * your groups as sections that open in place, then everything else by day.
 * Groups and pins live in this app's own prefs, so this works on any machine,
 * with or without Claude Desktop installed.
 */
function renderSessionsByDate(list, { flat = false } = {}) {
  if (!flat) {
    const pinned = list.filter(isPinned).sort(byRecent);
    if (pinned.length) {
      sectionHeader('Pinned');
      for (const session of pinned) renderSessionNode(session, dom.sessionList, { nest: false });
    }

    const roots = childGroups(null);
    const filed = new Set();
    let sectioned = false;
    for (const group of roots) {
      const keys = new Set(subtreeKeys(group));
      const members = list.filter((s) => keys.has(sessionKey(s)) && !isPinned(s)).sort(byRecent);
      for (const s of members) filed.add(sessionKey(s));
      if (!sectioned) {
        sectionHeader('Groups');
        sectioned = true;
      }
      const { row } = treeRow(dom.sessionList, {
        label: group.name,
        count: members.length,
        when: latestOf(members),
        openKey: `g:${group.id}`,
        onMenu: () => groupMenuItems(group),
        renderBody: (body) => {
          if (!members.length) {
            const empty = node('div', 'tree-empty muted small');
            empty.textContent = 'Drag chats here';
            body.appendChild(empty);
          }
          renderLimited(body, members, (session, target) => renderSessionNode(session, target, { nest: false }));
        },
      });
      dropTarget(row, { onSession: (key) => addToGroup(group, key) });
    }
    list = list.filter((s) => !isPinned(s) && !filed.has(sessionKey(s)));
  }

  let group = null;
  for (const session of flat ? list : topLevel(list)) {
    const label = dayGroup(session.lastModified);
    if (label !== group) {
      group = label;
      const header = node('div', 'session-group');
      header.textContent = label;
      dom.sessionList.appendChild(header);
    }
    renderSessionNode(session, dom.sessionList, { nest: !flat });
  }
}

function renderSessionsByProject(list, { flat = false } = {}) {
  const groups = new Map();
  for (const session of list) {
    const key = projectRootOf(session.cwd) || '(no folder)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(session);
  }
  const ordered = [...groups.entries()].sort(
    (a, b) => Math.max(...b[1].map((s) => s.lastModified)) - Math.max(...a[1].map((s) => s.lastModified)),
  );

  for (const [root, sessions] of ordered) {
    const collapsed = state.collapsedProjects.has(root);
    const wrap = node('div', 'project-group');

    const head = node('button', 'project-head');
    const caret = node('span', 'project-caret');
    caret.textContent = collapsed ? '▸' : '▾';
    const name = node('span', 'project-name');
    name.textContent = root === '(no folder)' ? root : root.split('/').filter(Boolean).pop() || root;
    const count = node('span', 'project-count');
    count.textContent = String(sessions.length);
    head.append(caret, name, count);
    head.title = tilde(root);


    const body = node('div', 'project-body');
    body.hidden = collapsed;
    const path = node('div', 'project-path');
    path.textContent = tilde(root);
    body.appendChild(path);
    const roots = flat ? sessions : rootsWithin(sessions);
    const within = new Set(sessions.map(sessionKey));
    for (const session of roots.sort((a, b) => b.lastModified - a.lastModified)) {
      renderSessionNode(session, body, { showProject: false, nest: !flat, within });
    }

    head.addEventListener('click', () => {
      const nowCollapsed = !body.hidden;
      body.hidden = nowCollapsed;
      caret.textContent = nowCollapsed ? '▸' : '▾';
      if (nowCollapsed) state.collapsedProjects.add(root);
      else state.collapsedProjects.delete(root);
      bridge.setPrefs({ collapsedProjects: [...state.collapsedProjects] });
    });

    wrap.append(head, body);
    dom.sessionList.appendChild(wrap);
  }
}

/** A target that accepts a dragged chat, a dragged group, or both. */
function dropTarget(element, { onSession = null, onGroup = null } = {}) {
  const accepts = (e) => {
    const types = [...e.dataTransfer.types];
    if (onSession && types.includes(DRAG_SESSION)) return 'session';
    if (onGroup && types.includes(DRAG_GROUP)) return 'group';
    return null;
  };
  element.addEventListener('dragover', (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    element.classList.add('drag-over');
  });
  element.addEventListener('dragleave', (e) => {
    if (!element.contains(e.relatedTarget)) element.classList.remove('drag-over');
  });
  element.addEventListener('drop', (e) => {
    const kind = accepts(e);
    if (!kind) return;
    e.preventDefault();
    e.stopPropagation();
    element.classList.remove('drag-over');
    const payload = e.dataTransfer.getData(kind === 'session' ? DRAG_SESSION : DRAG_GROUP);
    if (!payload) return;
    if (kind === 'session') onSession(payload);
    else onGroup(payload);
  });
}

/** Every group a chat or group could be filed into, deepest paths included. */
const groupTargets = (opts) => Groups.groupTargets(state.groups, opts);

function groupMenuItems(group) {
  const items = [
    { label: 'New subgroup…', action: () => createGroup({ parentId: group.id }) },
    { label: 'Rename group…', action: () => renameGroup(group) },
  ];
  // A group cannot move into itself or its own subtree.
  const targets = groupTargets({ exclude: group });
  if (targets.length || group.parentId) {
    items.push('sep', { heading: 'Move group to' });
    if (group.parentId) items.push({ label: 'Top level', action: () => moveGroup(group, null) });
    for (const target of targets) {
      if (target.id === group.parentId) continue;
      items.push({ label: groupPath(target), action: () => moveGroup(group, target.id) });
    }
  }
  items.push('sep', { label: 'Delete group', danger: true, action: () => deleteGroup(group) });
  return items;
}

/** One group header plus its subgroups and chats, recursively. */
function renderGroupNode(group, container, { list, flat, depth = 0 }) {
  const collapsed = state.collapsedGroups.has(group.id);
  const subs = childGroups(group.id);
  const members = group.sessions.map((k) => list.get(k)).filter(Boolean);
  const total = [...subtreeKeys(group)].filter((k) => list.has(k)).length;

  const wrap = node('div', `project-group group-group${depth ? ' is-sub' : ''}`);
  const head = node('div', 'project-head group-head');
  head.draggable = true;

  const caret = node('span', 'project-caret');
  caret.textContent = collapsed ? '▸' : '▾';
  const name = node('span', 'project-name');
  name.textContent = group.name;
  const count = node('span', 'project-count');
  count.textContent = String(total);
  if (total !== members.length) count.title = `${members.length} here, ${total} including subgroups`;

  const menuBtn = node('button', 'row-menu');
  menuBtn.textContent = '⋯';
  menuBtn.title = 'Group options';
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(menuBtn, groupMenuItems(group));
  });

  head.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(menuBtn, groupMenuItems(group));
  });

  head.append(caret, name, count, menuBtn);
  head.title = `${groupPath(group)}\nDrag a chat or group here`;

  const body = node('div', 'project-body');
  body.hidden = collapsed;
  if (!subs.length && !members.length) {
    const hint = node('div', 'group-empty');
    hint.textContent = 'Drag chats or groups here, or use the ⋯ menu.';
    body.appendChild(hint);
  }
  for (const sub of subs) renderGroupNode(sub, body, { list, flat, depth: depth + 1 });
  for (const session of members) renderSessionNode(session, body, { showProject: true, nest: !flat });

  const toggle = () => {
    const nowCollapsed = !body.hidden;
    body.hidden = nowCollapsed;
    caret.textContent = nowCollapsed ? '▸' : '▾';
    if (nowCollapsed) state.collapsedGroups.add(group.id);
    else state.collapsedGroups.delete(group.id);
    bridge.setPrefs({ collapsedGroups: [...state.collapsedGroups] });
  };
  caret.addEventListener('click', toggle);
  name.addEventListener('click', toggle);
  count.addEventListener('click', toggle);

  head.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(DRAG_GROUP, group.id);
    e.dataTransfer.effectAllowed = 'move';
    head.classList.add('dragging');
  });
  head.addEventListener('dragend', () => head.classList.remove('dragging'));

  const handlers = {
    onSession: (key) => addToGroup(group, key),
    onGroup: (id) => {
      const moving = groupById(id);
      if (moving && moving !== group) moveGroup(moving, group.id);
    },
  };
  dropTarget(head, handlers);
  dropTarget(body, handlers);

  wrap.append(head, body);
  container.appendChild(wrap);
}

/* ------------------------------ resizing ------------------------------ */

const PANE_LIMITS = {
  sidebar: { min: 190, max: 520, base: 260 },
  panel: { min: 230, max: 560, base: 300 },
};

/** The narrowest the chat column is allowed to get before the panes give way. */
const CHAT_MIN_WIDTH = 440;

/**
 * Lay out both side panes, shrinking them when the window cannot spare the
 * width they ask for.
 *
 * Widths were clamped only against their own min and max, never against the
 * window: a sidebar dragged to 520 and a panel to 440 left the chat a 210px
 * ribbon in an 1180px window, with the folder chip spilling under the panel.
 * The dragged width stays in prefs and comes back when the window grows; the
 * panel yields first, being the secondary pane.
 */
function layoutPanes() {
  const chrome = [dom.sidebarResizer, dom.panelResizer]
    .reduce((n, el) => n + (el && el.offsetParent ? el.offsetWidth : 0), 0);
  const budget = window.innerWidth - chrome - CHAT_MIN_WIDTH;
  const shown = (name) => !dom.app.classList.contains(`${name}-hidden`);
  let sidebar = shown('sidebar') ? state.sidebarWidth : 0;
  let panel = shown('panel') ? state.panelWidth : 0;
  let over = sidebar + panel - budget;
  if (over > 0) {
    const fromPanel = Math.min(over, Math.max(0, panel - PANE_LIMITS.panel.min));
    panel -= fromPanel;
    over -= fromPanel;
  }
  if (over > 0) sidebar -= Math.min(over, Math.max(0, sidebar - PANE_LIMITS.sidebar.min));
  for (const [element, width] of [[dom.sidebar, sidebar], [dom.panel, panel]]) {
    element.style.flex = `0 0 ${Math.round(width)}px`;
    element.style.width = `${Math.round(width)}px`;
  }
}

function setPaneWidth(which, width, { save = true } = {}) {
  const limits = PANE_LIMITS[which];
  const clamped = Math.round(Math.min(limits.max, Math.max(limits.min, width)));
  state[`${which}Width`] = clamped;
  layoutPanes();
  if (save) bridge.setPrefs({ [`${which}Width`]: clamped });
  return clamped;
}

/**
 * Drag to resize, double-click to reset, arrow keys for fine adjustment.
 * The sidebar grows rightward and the panel leftward, hence the sign flip.
 */
function wireResizer(handle, which) {
  const sign = which === 'sidebar' ? 1 : -1;
  let startX = 0;
  let startWidth = 0;

  const onMove = (e) => setPaneWidth(which, startWidth + sign * (e.clientX - startX), { save: false });
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    document.body.classList.remove('resizing');
    handle.classList.remove('dragging');
    bridge.setPrefs({ [`${which}Width`]: state[`${which}Width`] });
  };

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    startX = e.clientX;
    startWidth = (which === 'sidebar' ? dom.sidebar : dom.panel).getBoundingClientRect().width;
    document.body.classList.add('resizing');
    handle.classList.add('dragging');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  handle.addEventListener('dblclick', () => setPaneWidth(which, PANE_LIMITS[which].base));

  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 24 : 8;
    if (e.key === 'ArrowLeft') setPaneWidth(which, state[`${which}Width`] - sign * step);
    else if (e.key === 'ArrowRight') setPaneWidth(which, state[`${which}Width`] + sign * step);
    else return;
    e.preventDefault();
  });
}

/* ------------------------------ archiving ------------------------------ */

/** A chat untouched for this long is offered for archiving. */
const STALE_DAYS = 7;
const STALE_MS = STALE_DAYS * 24 * 60 * 60 * 1000;


const isArchived = (session) => state.archived.has(sessionKey(session));

const saveArchive = () =>
  bridge.setPrefs({ archived: [...state.archived], archiveDecisions: state.archiveDecisions });

/** Chats idle past the cutoff that the user has not already ruled on. */
function staleSessions() {
  const now = Date.now();
  return state.sessions
    .filter((session) => {
      const key = sessionKey(session);
      if (state.archived.has(key)) return false;
      if (state.pinned.has(key)) return false;
      if (key === `${state.activeProfileId}:${state.activeSessionId}`) return false;
      if (findView((v) => `${v.saved.activeProfileId || v.saved.profileId}:${v.saved.activeSessionId}` === key)) return false;
      if (now - session.lastModified < STALE_MS) return false;
      const decision = state.archiveDecisions[key];
      if (decision?.action === 'keep') return false;
      // "Not now" goes quiet for another full cutoff before asking again.
      if (decision?.action === 'snooze' && now - decision.at < STALE_MS) return false;
      return true;
    })
    .sort((a, b) => a.lastModified - b.lastModified);
}

async function setArchived(keys, archived) {
  for (const key of keys) {
    if (archived) state.archived.add(key);
    else state.archived.delete(key);
  }
  await saveArchive();
  renderSessions();
}

/**
 * Ask about every idle chat at once. One prompt per chat would mean dozens of
 * dialogs on a busy history, so they are offered as a single checklist.
 */
/** Kept for the View menu's old name: opens the Tidy up review. */
const promptStale = () => openTidyUp();

/** Chats Claude Desktop archived that this app has not yet followed. */
const desktopArchivedPending = () =>
  state.sessions.filter((s) => s.archivedInDesktop && !state.archived.has(sessionKey(s)) && !state.desktopArchiveSeen.has(sessionKey(s)));

/** The quiet sidebar link that replaces the launch pop-up. */
function renderTidyLink() {
  const link = el('tidy-link');
  if (!link) return;
  const n = staleSessions().length + desktopArchivedPending().length;
  link.hidden = !n;
  link.textContent = `${n} idle · Tidy up`;
}

const TIDY_BUCKETS = [
  { label: 'Idle over a month', min: 30 },
  { label: 'Idle 2–4 weeks', min: 14 },
  { label: `Idle ${STALE_DAYS}–14 days`, min: STALE_DAYS },
];

/**
 * Review idle chats in one place, when you choose to: each can be kept,
 * archived (hidden, nothing deleted) or marked Done (archived, compressed,
 * and its worktree offered for removal when that is safe). Nothing happens
 * until Apply.
 */
function openTidyUp() {
  const stale = staleSessions();
  const fromDesktop = desktopArchivedPending();
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet worktrees-sheet');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());

  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Tidy up idle chats';
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.addEventListener('click', close);
  head.append(h, x);
  const sub = node('p', 'muted small');
  sub.textContent = stale.length || fromDesktop.length
    ? 'Archive hides a chat (nothing deleted). Done also compresses it to about a third and offers to remove its worktree when nothing in it would be lost. Pinned chats never show here.'
    : `No chat has been idle for ${STALE_DAYS} days. Nothing to tidy.`;
  sheet.append(head, sub);

  const choice = new Map(); // key -> 'keep' | 'archive' | 'done'
  const list = node('div', 'wt-list');
  const now = Date.now();
  const section = (label, sessions, defaultAction) => {
    if (!sessions.length) return;
    const bar = node('div', 'tidy-section');
    const name = node('span', 'session-group');
    name.textContent = `${label} · ${sessions.length}`;
    const all = node('select', 'meta-select');
    for (const [v, t] of [['', 'Set all…'], ['keep', 'Keep all'], ['archive', 'Archive all'], ['done', 'Done all']]) {
      const o = node('option');
      o.value = v;
      o.textContent = t;
      all.appendChild(o);
    }
    bar.append(name, all);
    list.appendChild(bar);
    const selects = [];
    for (const s of sessions) {
      const key = sessionKey(s);
      choice.set(key, defaultAction);
      const row = node('div', 'tidy-row');
      const title = node('span', 'wt-name');
      title.textContent = s.title;
      const meta = node('span', 'wt-meta');
      const wt = worktreeNameOf(s.cwd);
      meta.textContent = [relativeTime(s.lastModified), shortPath(s.cwd), s.fileSize ? bytes(s.fileSize) : '', wt ? `worktree ${wt}` : '']
        .filter(Boolean)
        .join(' · ');
      const pick = node('select', 'meta-select');
      for (const [v, t] of [['keep', 'Keep'], ['archive', 'Archive'], ['done', 'Done']]) {
        const o = node('option');
        o.value = v;
        o.textContent = t;
        pick.appendChild(o);
      }
      pick.value = defaultAction;
      pick.addEventListener('change', () => {
        choice.set(key, pick.value);
        update();
      });
      selects.push([key, pick]);
      const text = node('div', 'tidy-text');
      text.append(title, meta);
      row.append(text, pick);
      list.appendChild(row);
    }
    all.addEventListener('change', () => {
      if (!all.value) return;
      for (const [key, pick] of selects) {
        pick.value = all.value;
        choice.set(key, all.value);
      }
      all.value = '';
      update();
    });
  };
  section('Archived in Claude Desktop', fromDesktop, 'archive');
  for (const bucket of TIDY_BUCKETS) {
    const upper = TIDY_BUCKETS[TIDY_BUCKETS.indexOf(bucket) - 1]?.min ?? Infinity;
    section(bucket.label, stale.filter((s) => {
      const days = (now - s.lastModified) / 86400000;
      return days >= bucket.min && days < upper;
    }), 'keep');
  }
  sheet.appendChild(list);

  const actions = node('div', 'pf-actions');
  const snooze = node('button', 'btn btn-ghost btn-sm');
  snooze.textContent = 'Not now';
  snooze.title = 'Hide the Tidy up link for these until another week passes';
  const spacer = node('div', 'spacer');
  const apply = node('button', 'btn btn-accent btn-sm');
  const update = () => {
    const counts = { archive: 0, done: 0 };
    for (const v of choice.values()) if (v in counts) counts[v] += 1;
    apply.disabled = !counts.archive && !counts.done;
    apply.textContent = apply.disabled ? 'Apply' : `Apply · ${counts.archive} archive, ${counts.done} done`;
  };
  update();
  snooze.addEventListener('click', async () => {
    const at = Date.now();
    for (const s of stale) state.archiveDecisions[sessionKey(s)] = { action: 'snooze', at };
    await saveArchive();
    close();
    renderTidyLink();
  });
  apply.addEventListener('click', async () => {
    const at = Date.now();
    const done = [];
    for (const [key, v] of choice) {
      state.desktopArchiveSeen.add(key);
      if (v === 'keep') state.archiveDecisions[key] = { action: 'keep', at };
      if (v === 'archive' || v === 'done') state.archived.add(key);
      if (v === 'done') done.push(state.sessionsByKey.get(key));
    }
    await saveArchive();
    bridge.setPrefs({ desktopArchiveSeen: [...state.desktopArchiveSeen] });
    close();
    renderSessions();
    if (done.filter(Boolean).length) await markDone(done.filter(Boolean), { confirm: false });
  });
  actions.append(snooze, spacer, apply);
  sheet.appendChild(actions);
}

/**
 * Done with a chat: archive it, compress its transcripts, and offer to remove
 * the worktree it ran in when nothing there would be lost.
 */
async function markDone(sessions, { confirm = true } = {}) {
  for (const s of sessions) state.archived.add(sessionKey(s));
  await saveArchive();
  renderSessions();
  await compressSessions(sessions, { confirm });
  const keys = new Set(sessions.map(sessionKey));
  if (!sessions.some((s) => worktreeNameOf(s.cwd))) return;
  const scan = await bridge.scanWorktrees();
  if (!scan.ok) return;
  const safe = scan.items.filter((i) => i.action !== 'keep' && i.chats.some((c) => keys.has(c.key)));
  const kept = scan.items.filter((i) => i.action === 'keep' && i.chats.some((c) => keys.has(c.key)));
  if (!safe.length) {
    if (kept.length) showBanner(`Kept ${kept.length} worktree${kept.length === 1 ? '' : 's'}: ${kept[0].reasons.join(', ')}.`);
    return;
  }
  const size = safe.reduce((n, i) => n + (i.size || 0), 0);
  const ok = await askConfirm(
    `Also remove ${safe.length} worktree${safe.length === 1 ? '' : 's'}?`,
    `${safe.map((i) => i.branch || i.path.split('/').pop()).join(', ')} (${bytes(size)}). Nothing uncommitted, every commit is on a remote, and no chat runs there. Removal is never forced.`,
    'Remove worktrees',
  );
  if (!ok) return;
  const r = await bridge.removeWorktrees({ items: safe.map(({ repo, path, branch }) => ({ repo, path, branch })) });
  const removed = r.ok ? r.results.filter((x) => x.ok).length : 0;
  showBanner(`Removed ${removed} worktree${removed === 1 ? '' : 's'}.`);
}

/* --------------------------- groups (disclosure tree) --------------------------- */

/** Projects as index rows, disambiguated by parent when two share a name. */
function projectRows(sessions) {
  const byRoot = new Map();
  for (const session of sessions) {
    const root = projectRootOf(session.cwd) || '(no folder)';
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(session);
  }
  const base = (root) => (root === '(no folder)' ? root : root.split('/').filter(Boolean).pop() || root);
  const counts = new Map();
  for (const root of byRoot.keys()) counts.set(base(root), (counts.get(base(root)) || 0) + 1);

  return [...byRoot.entries()]
    .map(([root, items]) => {
      const name = base(root);
      // "server · GF4" when the folder name alone would be ambiguous.
      const parent = root.split('/').filter(Boolean).slice(-2, -1)[0];
      return {
        kind: 'project',
        id: root,
        name,
        suffix: counts.get(name) > 1 && parent ? parent : null,
        sessions: items,
      };
    })
    .sort((a, b) => {
      // Plain code-unit order on the lowercased name, so ".claude" leads the
      // letters rather than being collated as "claude"; the catch-all sinks.
      if (a.id === '(no folder)') return 1;
      if (b.id === '(no folder)') return -1;
      const x = a.name.toLowerCase(), y = b.name.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
}

const byRecent = (a, b) => b.lastModified - a.lastModified;

const isOpen = (key) => state.openRows.has(key);
function setOpen(key, open) {
  if (open) state.openRows.add(key);
  else state.openRows.delete(key);
  bridge.setPrefs({ openRows: [...state.openRows] });
}

/**
 * A row that opens in place: caret, name, count, optional menu, children below.
 * `renderBody` is called the first time the row opens rather than up front, so
 * a sidebar of 26 projects does not build every chat row to show a closed list.
 */
function treeRow(container, { label, suffix = null, count = null, when = null, openKey, title = null, onMenu = null, renderBody }) {
  const wrap = node('div', 'tree-node');
  const row = node('div', 'browse-row');
  const open = isOpen(openKey);
  if (open) wrap.classList.add('open');

  const button = node('button', 'browse-main');
  const caret = node('span', 'browse-caret', CARET_SVG);
  button.appendChild(caret);
  const text = node('span', 'browse-label');
  text.textContent = label;
  button.appendChild(text);
  if (suffix) {
    const extra = node('span', 'browse-suffix');
    extra.textContent = `\u00b7 ${suffix}`;
    button.appendChild(extra);
  }
  // Last activity, so a closed row still says whether anything happened there.
  if (when) {
    const at = node('span', 'browse-when');
    at.textContent = relativeTime(when);
    button.appendChild(at);
  }
  if (count !== null) {
    const badge = node('span', 'browse-count');
    badge.textContent = String(count);
    button.appendChild(badge);
  }
  if (title) button.title = title;
  row.appendChild(button);

  if (onMenu) {
    const menuBtn = node('button', 'row-menu');
    menuBtn.textContent = '\u22ef';
    menuBtn.title = 'Options';
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMenu(menuBtn, onMenu());
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMenu(menuBtn, onMenu());
    });
    row.appendChild(menuBtn);
  }

  const body = node('div', 'tree-body');
  body.hidden = !open;
  let built = open;
  if (open) renderBody(body);

  // The click lives on the row, not the button: `.browse-row` carries 6px of
  // side padding for the inset hover pill, and a click landing there would
  // otherwise hit a container with no handler. The menu button stops
  // propagation, so it keeps its own clicks.
  row.addEventListener('click', () => {
    const nowOpen = body.hidden;
    if (nowOpen && !built) {
      renderBody(body);
      built = true;
    }
    body.hidden = !nowOpen;
    wrap.classList.toggle('open', nowOpen);
    setOpen(openKey, nowOpen);
  });

  wrap.append(row, body);
  container.appendChild(wrap);
  return { wrap, row, body };
}

/** Rows a long group shows before "Show more"; a 99-chat group is a wall otherwise. */
const ROWS_BEFORE_MORE = 10;

/** Draw sessions into `into`, the newest ROWS_BEFORE_MORE first and the rest on request. */
function renderLimited(into, sessions, draw) {
  const head = sessions.slice(0, ROWS_BEFORE_MORE);
  const rest = sessions.slice(ROWS_BEFORE_MORE);
  for (const session of head) draw(session, into);
  if (!rest.length) return;
  const more = node('button', 'show-more');
  more.textContent = `Show ${rest.length} more`;
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const frag = document.createDocumentFragment();
    for (const session of rest) draw(session, frag);
    more.replaceWith(frag);
  });
  into.appendChild(more);
}

const latestOf = (sessions) => sessions.reduce((t, s) => Math.max(t, s.lastModified || 0), 0) || null;

/** Close every open row in the sidebar: groups, folders, Archived, linked chats. */
function collapseSidebar() {
  state.openRows.clear();
  for (const s of state.sessions) if (state.childrenByParent.has(sessionKey(s))) state.collapsedParents.add(sessionKey(s));
  bridge.setPrefs({ openRows: [], collapsedParents: [...state.collapsedParents] });
  renderSessions();
}

/** Open every group (folders stay closed: opening 26 of them is noise). */
function expandGroups() {
  for (const group of state.groups) state.openRows.add(`g:${group.id}`);
  bridge.setPrefs({ openRows: [...state.openRows] });
  renderSessions();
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
 * Show or hide Archived, from the View menu. Off by default: archived chats are
 * put away, so a permanent row for them is clutter in a list of live work.
 */
function toggleArchived(show = !state.showArchived) {
  state.showArchived = show;
  const patch = { showArchived: show };
  if (show) {
    state.sidebarMode = 'group';
    state.filter = '';
    dom.sessionSearch.value = '';
    state.openRows.add('archived');
    patch.sidebarMode = 'group';
    patch.openRows = [...state.openRows];
  }
  bridge.setPrefs(patch);
  renderSessions();
  if (!show) return;
  // Archived sits last, so its chats open below the fold. scrollIntoView
  // overshoots and leaves the heading off-screen, so place the row by hand.
  const row = dom.sessionList.querySelector('.tree-node.archived .browse-row');
  if (row) {
    dom.sessionList.scrollTop +=
      row.getBoundingClientRect().top - dom.sessionList.getBoundingClientRect().top;
  }
}

/** Groups, then projects, then anything archived \u2014 each opening in place. */
function renderGroupsTree(list, { flat }) {
  const byKey = new Map(list.map((s) => [sessionKey(s), s]));
  const grouped = groupedKeys();

  const groupNode = (container, group) => {
    const inGroup = [...subtreeKeys(group)].map((k) => byKey.get(k)).filter(Boolean);
    const total = inGroup.length;
    const { row, body } = treeRow(container, {
      label: group.name,
      count: total || null,
      when: latestOf(inGroup),
      openKey: `g:${group.id}`,
      onMenu: () => groupMenuItems(group),
      renderBody: (into) => {
        for (const sub of childGroups(group.id)) groupNode(into, sub);
        const members = group.sessions.map((k) => byKey.get(k)).filter(Boolean);
        // A chat linked beneath a member but filed in another group belongs
        // under that group, not nested here as well.
        const own = subtreeKeys(group);
        const elsewhere = new Set([...grouped].filter((k) => !own.has(k)));
        renderLimited(into, members.sort(byRecent), (session, target) =>
          renderSessionNode(session, target, { nest: !flat, exclude: elsewhere }),
        );
        if (!members.length && !childGroups(group.id).length) {
          const hint = node('div', 'group-empty');
          hint.textContent = 'Drag chats here, or use a chat\u2019s \u22ef menu.';
          into.appendChild(hint);
        }
        dropTarget(into, { onSession: (key) => addToGroup(group, key) });
      },
    });
    dropTarget(row, {
      onSession: (key) => addToGroup(group, key),
      onGroup: (id) => {
        const moving = groupById(id);
        if (moving && moving !== group) moveGroup(moving, group.id);
      },
    });
    return body;
  };

  // Pinned first, then your groups, then folders: three kinds of row that
  // used to sit in one undifferentiated list, so a group and a folder looked
  // the same.
  const pinned = list.filter(isPinned).sort(byRecent);
  if (pinned.length && !flat) {
    sectionHeader('Pinned');
    for (const session of pinned) renderSessionNode(session, dom.sessionList, { nest: false });
  }
  const roots = childGroups(null);
  if (roots.length) sectionHeader('Groups');
  for (const group of roots) groupNode(dom.sessionList, group);

  // A chat filed in a group is shown under that group — together with any
  // chats linked beneath it — so the folder rows below list only what is
  // still loose. `groupedKeys` was written for this pruning and never
  // applied, so every grouped chat appeared twice in this view: once under
  // its group and again under its folder. The link chain has to be walked
  // too, or a chat whose parent is grouped shows under the group nested and
  // under its folder as a root.
  const claimed = (key) => {
    const seen = new Set();
    for (let at = key; at && !seen.has(at); at = state.parentByChild.get(at)) {
      if (grouped.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  const loose = list.filter((session) => !claimed(sessionKey(session)) && !(pinned.length && !flat && isPinned(session)));

  // Folders by latest activity: the one you worked in today comes first, not
  // whichever name sorts first.
  const folders = projectRows(loose).sort((a, b) => (latestOf(b.sessions) || 0) - (latestOf(a.sessions) || 0));
  if (folders.length) sectionHeader('Folders');
  for (const project of folders) {
    treeRow(dom.sessionList, {
      label: project.name,
      suffix: project.suffix,
      count: project.sessions.length,
      when: latestOf(project.sessions),
      openKey: `p:${project.id}`,
      title: project.id === '(no folder)' ? null : tilde(project.id),
      onMenu: () => projectMenuItems(project),
      renderBody: (into) => {
        const roots = flat ? project.sessions : rootsWithin(project.sessions);
        const within = new Set(project.sessions.map(sessionKey));
        renderLimited(into, roots.sort(byRecent), (session, target) =>
          renderSessionNode(session, target, { showProject: false, nest: !flat, within }),
        );
      },
    });
  }

  if (state.showArchived && state.archived.size) {
    const { wrap } = treeRow(dom.sessionList, {
      label: 'Archived',
      count: state.archived.size,
      openKey: 'archived',
      renderBody: (into) => {
        const archived = state.sessions.filter((s) => state.archived.has(sessionKey(s)));
        for (const session of archived.sort(byRecent)) renderSessionNode(session, into, { nest: false });
      },
    });
    wrap.classList.add('archived');
  }

  if (!state.groups.length && !list.length) {
    const hint = node('div', 'group-empty standalone');
    hint.textContent = 'Nothing yet.';
    dom.sessionList.appendChild(hint);
  }
}

/* --------------------------- search in chats --------------------------- */

/**
 * S3. Step one reads the listed chats for the words, in the main process: no
 * model, no tokens, nothing loaded into the open chat. Step two is optional:
 * a Haiku sub-agent reads only the snippets and picks the chats that answer
 * the question, for when the words alone match too much.
 */
async function searchInsideChats(term) {
  state.textSearch = { term, loading: true, hits: [], picks: null };
  renderSessions();
  const result = await bridge.searchChats({ term });
  if (!state.textSearch || state.textSearch.term !== term) return;
  state.textSearch = { term, loading: false, hits: result.ok ? result.hits : [], picks: null, error: result.ok ? null : result.error };
  renderSessions();
}

async function rankTextSearch() {
  const ts = state.textSearch;
  if (!ts?.hits.length) return;
  ts.ranking = true;
  renderSessions();
  const candidates = ts.hits.slice(0, 30).map((h) => ({ title: h.title, snippets: h.snippets }));
  const result = await bridge.rankSearch({ profileId: state.profileId, question: ts.term, candidates });
  if (state.textSearch !== ts) return;
  ts.ranking = false;
  if (result.ok) {
    ts.picks = result.picks;
    recordSpend(result.costUsd);
    renderSpend();
  } else {
    ts.error = result.error;
  }
  renderSessions();
}

function renderTextSearch() {
  const ts = state.textSearch;
  const head = node('div', 'search-head');
  const label = node('span');
  label.textContent = ts.loading
    ? `Searching inside chats for "${ts.term}"…`
    : `${ts.hits.length} chat${ts.hits.length === 1 ? '' : 's'} mention "${ts.term}"`;
  head.appendChild(label);
  if (!ts.loading && ts.hits.length > 1 && !ts.picks) {
    const ask = node('button', 'link-btn');
    ask.textContent = ts.ranking ? 'Asking Haiku…' : 'Ask Haiku which fits';
    ask.title = 'A Haiku sub-agent reads only these snippets and picks the best matches. About a cent.';
    ask.disabled = Boolean(ts.ranking);
    ask.addEventListener('click', rankTextSearch);
    head.appendChild(ask);
  }
  dom.sessionList.appendChild(head);
  if (ts.error) {
    const err = node('div', 'group-empty');
    err.textContent = ts.error;
    dom.sessionList.appendChild(err);
  }

  const ordered = ts.picks
    ? [...ts.picks.map((p) => ({ hit: ts.hits[p.index], why: p.why })), ...ts.hits.filter((_, i) => !ts.picks.some((p) => p.index === i)).map((hit) => ({ hit }))]
    : ts.hits.map((hit) => ({ hit }));
  for (const { hit, why } of ordered) {
    const session = state.sessionsByKey.get(`${hit.profileId}:${hit.sessionId}`);
    const row = node('button', 'search-hit');
    const title = node('span', 'session-title');
    title.textContent = hit.title;
    const meta = node('span', 'search-count');
    meta.textContent = `${hit.count}×`;
    const top = node('span', 'search-top');
    top.append(title, meta);
    row.appendChild(top);
    if (why) {
      const reason = node('span', 'search-why');
      reason.textContent = why;
      row.appendChild(reason);
    }
    for (const snip of hit.snippets) {
      const line = node('span', 'search-snippet');
      line.textContent = snip;
      row.appendChild(line);
    }
    if (session) row.addEventListener('click', () => openSession(session));
    else row.disabled = true;
    dom.sessionList.appendChild(row);
  }
}

function renderSessions() {
  if (state.textSearch && state.textSearch.term === state.filter.trim()) {
    dom.sessionList.innerHTML = '';
    renderTextSearch();
    return;
  }
  closeMenu();
  const term = state.filter.trim().toLowerCase();
  const list = state.sessions.filter(
    (s) =>
      !isArchived(s) &&
      (!term || s.title.toLowerCase().includes(term) || (s.cwd || '').toLowerCase().includes(term)),
  );
  // While searching, show every match in one flat list: a hit whose parent did
  // not match would otherwise be hidden inside a collapsed branch.
  const flat = Boolean(term);

  // The list now re-renders on its own when history changes on disk, so hold
  // the scroll position: otherwise reading an old chat throws you to the top
  // whenever anything writes a transcript.
  const scrollWas = dom.sessionList.scrollTop;
  state.shownThisPass = new Set();
  dom.sessionList.innerHTML = '';
  if (!flat) renderBackgroundChats();
  if (!flat && state.showArchived) renderCompressed();
  dom.sessionList.classList.toggle('browsing', state.sidebarMode === 'group');
  // Searching inside a drilled-in level would hide matches elsewhere, so a
  // search always lands back on a flat result list.
  if (state.sidebarMode === 'group' && !flat) renderGroupsTree(list, { flat });
  else if (state.sidebarMode === 'project') renderSessionsByProject(list, { flat });
  else renderSessionsByDate(list, { flat });

  const counts = [`${list.length} chat${list.length === 1 ? '' : 's'}`];
  if (state.archived.size) counts.push(`${state.archived.size} archived`);
  if (state.sidebarMode === 'group' && !flat) {
    const roots = childGroups(null).length;
    if (roots) counts.push(`${roots} group${roots === 1 ? '' : 's'}`);
  } else if (state.parentByChild.size && !flat) {
    counts.push(`${state.parentByChild.size} linked`);
  }
  dom.sessionCount.textContent = counts.join(' · ');
  renderTidyLink();

  for (const button of dom.sidebarModes.querySelectorAll('button')) {
    button.classList.toggle('active', button.dataset.mode === state.sidebarMode);
  }
  dom.sessionList.scrollTop = scrollWas;
}

let refreshInFlight = false;
let refreshQueued = false;

async function refreshSessions() {
  // Disk events arrive in bursts. Running passes concurrently would double the
  // work and let a slower one overwrite a newer result, so a second request
  // waits and runs once at the end.
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  refreshInFlight = true;
  try {
    const result = await bridge.listSessions({ limit: 300 });
    if (!result.ok) return showBanner(result.error, result.remedy);
    // Most refreshes find nothing new. Rebuilding the list anyway is what made
    // it flicker and drop hover state, so only redraw when a row changed.
    const sig = result.sessions.map((s) => `${sessionKey(s)}|${s.lastModified}|${s.title}|${s.legs || 1}`).join('\n');
    state.sessions = result.sessions;
    state.sessionsByKey = new Map(state.sessions.map((s) => [sessionKey(s), s]));
    if (sig !== state.sidebarSig) {
      state.sidebarSig = sig;
      renderSessions();
    }
    // The hierarchy needs a transcript scan, so it lands a moment later.
    refreshSessionTree();
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      refreshSessions();
    }
  }
}

/** Load parent/child links and live status, then re-nest the sidebar. */
async function refreshSessionTree() {
  const result = await bridge.getSessionTree();
  if (!result.ok) return;
  // Same links and live states as last time: nothing to redraw.
  const treeSig = JSON.stringify(result.tree) + state.sidebarSig;
  if (treeSig === state.treeSig) return;
  state.treeSig = treeSig;

  state.childrenByParent = new Map();
  state.parentByChild = new Map();
  state.liveStatus = new Map();

  for (const live of result.tree.liveStatus) {
    if (live.status) state.liveStatus.set(`${live.profileId}:${live.sessionId}`, live.status);
  }
  for (const pair of result.tree.childToParent) {
    state.parentByChild.set(`${pair.profileId}:${pair.child}`, `${pair.profileId}:${pair.parent}`);
  }
  // Keep only children we have a session row for, and only where the child
  // agrees this is its parent (hierarchy() already broke ties and cycles).
  for (const parent of result.tree.parents) {
    const key = `${parent.profileId}:${parent.sessionId}`;
    const kids = parent.children
      .map((c) => `${parent.profileId}:${c.sessionId}`)
      .filter((k) => state.sessionsByKey.has(k) && state.parentByChild.get(k) === key);
    if (kids.length) state.childrenByParent.set(key, kids);
  }
  // Branches made by fork, rewind or edit sit under the chat they came from.
  for (const [child, parent] of Object.entries(state.forks)) {
    if (!state.sessionsByKey.has(child) || !state.sessionsByKey.has(parent) || state.parentByChild.has(child)) continue;
    state.parentByChild.set(child, parent);
    state.childrenByParent.set(parent, [...(state.childrenByParent.get(parent) || []), child]);
  }
  renderSessions();
}


/* ---------------------------- profile + cwd ---------------------------- */

/* ------------------------------ providers ------------------------------ */

const providerOf = (id) => state.profiles.find((p) => p.id === id) || null;
const providerLabel = (id) => providerOf(id)?.label || id;
/** Two-letter badge for a sidebar row: "AI" for a subscription, else the name's start. */
function providerBadge(id) {
  const p = providerOf(id);
  if (p?.type === 'claude-ai') return 'AI';
  return String(p?.label || id).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
}

/** Provider ids your saved groups, pins or archive still use but no provider has. */
function orphanProviderIds() {
  const keys = [...state.groups.flatMap((g) => g.sessions), ...state.pinned, ...state.archived];
  const known = new Set(state.profiles.map((p) => p.id));
  return [...new Set(keys.map((k) => String(k).split(':')[0]))].filter((id) => id && !known.has(id));
}

const PROVIDER_FIELDS = {
  'claude-ai': [],
  'api-key': [{ secret: true, label: 'API key', placeholder: 'sk-ant-…' }],
  bedrock: [
    { key: 'region', label: 'AWS region', placeholder: 'us-east-1' },
    { key: 'awsProfile', label: 'AWS profile (optional)', placeholder: 'default chain if empty' },
  ],
  vertex: [
    { key: 'region', label: 'Region', placeholder: 'us-east5' },
    { key: 'projectId', label: 'Project id', placeholder: 'my-gcp-project' },
  ],
  gateway: [
    { key: 'baseUrl', label: 'Base URL', placeholder: 'https://gateway.example.com/anthropic' },
    { secret: true, label: 'Token', placeholder: 'stored encrypted in the Keychain' },
    { key: 'keychainItem', top: true, label: 'Or read the token from a Keychain item', placeholder: 'Keychain item name' },
    { key: 'headers', label: 'Extra headers (optional)', placeholder: 'x-header-name: value', area: true },
    { key: 'disableBetas', label: 'Turn off experimental betas (some gateways reject them)', check: true },
  ],
};
/** Current Claude model ids, the {model} a name pattern expands to. */
const CURRENT_MODEL_IDS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };

const MODEL_FIELDS = [
  { key: 'model', label: 'Default model', placeholder: 'leave empty for the CLI default' },
  { key: 'opusModel', label: 'Opus model id' },
  { key: 'sonnetModel', label: 'Sonnet model id' },
  { key: 'haikuModel', label: 'Haiku model id' },
];

let providersView = null;

async function openProviders(editId = null) {
  const data = await bridge.listProviders();
  if (!data.ok) return showBanner(data.error || 'Could not read providers.');
  providersView?.remove();
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  providersView = backdrop;
  const close = () => {
    backdrop.remove();
    providersView = null;
  };
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());

  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Providers';
  const sub = node('p', 'muted small');
  sub.textContent = 'Where your chats run. Each provider can keep its own history folder. Secrets are encrypted with your Keychain and never shown again.';
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.title = 'Close';
  x.addEventListener('click', close);
  head.append(h, x);
  sheet.append(head, sub);

  const layout = node('div', 'providers-layout');
  const list = node('div', 'providers-list');
  const form = node('div', 'providers-form');
  layout.append(list, form);
  sheet.appendChild(layout);

  const health = new Map(data.health.map((p) => [p.id, p]));
  const showForm = (provider) => {
    for (const row of list.querySelectorAll('.provider-row')) row.classList.toggle('active', row.dataset.id === (provider?.id || ''));
    renderProviderForm(form, provider, data, { onSaved: async (id) => { await reloadProfiles(); openProviders(id); }, onClose: close });
  };
  for (const p of data.providers) {
    const row = node('button', 'provider-row');
    row.dataset.id = p.id;
    const name = node('span', 'provider-name');
    name.textContent = p.label;
    const kind = node('span', 'provider-kind');
    kind.textContent = data.types[p.type]?.label || p.type;
    const ok = health.get(p.id)?.ok;
    const dot = node('span', `status-dot ${ok ? 'live' : 'bad'}`);
    dot.title = ok ? 'Ready' : health.get(p.id)?.reason || 'Not ready';
    row.append(dot, name, kind);
    row.addEventListener('click', () => showForm(p));
    list.appendChild(row);
  }
  const add = node('button', 'provider-row add');
  add.textContent = '+ Add provider';
  add.addEventListener('click', () => showForm(null));
  list.appendChild(add);
  showForm(data.providers.find((p) => p.id === editId) || data.providers[0]);
}

function renderProviderForm(form, provider, data, { onSaved, onClose }) {
  form.innerHTML = '';
  const isNew = !provider;
  const draft = provider
    ? JSON.parse(JSON.stringify(provider))
    : { id: '', label: '', type: 'gateway', configDir: '', fields: {}, shareConnectors: true, keychainItem: '', hasStoredSecret: false };
  let secret;
  let clearSecret = false;

  const field = (labelText, input, hint) => {
    const wrap = node('label', 'pf-field');
    const l = node('span', 'pf-label');
    l.textContent = labelText;
    wrap.append(l, input);
    if (hint) {
      const h = node('span', 'pf-hint');
      h.textContent = hint;
      wrap.appendChild(h);
    }
    form.appendChild(wrap);
    return input;
  };
  const text = (value, placeholder = '', type = 'text') => {
    const i = node('input', 'input');
    i.type = type;
    i.value = value || '';
    i.placeholder = placeholder;
    i.spellcheck = false;
    return i;
  };

  const name = field('Name', text(draft.label, 'e.g. Work gateway'));
  name.addEventListener('input', () => (draft.label = name.value));

  const type = node('select', 'input');
  for (const [key, t] of Object.entries(data.types)) {
    const o = node('option');
    o.value = key;
    o.textContent = t.label;
    type.appendChild(o);
  }
  type.value = draft.type;
  type.disabled = !isNew;
  field('Type', type, isNew ? null : 'The type is fixed once saved; add a new provider to change it.');
  type.addEventListener('change', () => {
    draft.type = type.value;
    renderTypeFields();
  });

  if (isNew) {
    const orphans = orphanProviderIds();
    const id = field('ID (optional)', text('', 'made from the name'), orphans.length
      ? `Your groups and pins still refer to: ${orphans.join(', ')}. Use one of those ids to bring those chats back under this provider.`
      : 'Chats are filed under this id. Leave empty unless you are re-creating an old provider.');
    id.addEventListener('input', () => (draft.id = id.value.trim()));
  }

  const folder = text(draft.configDir, '~/.claude (shared with the CLI)');
  const dl = node('datalist');
  dl.id = 'pf-dirs';
  for (const dir of ['~/.claude', ...data.unlinkedDirs.map(tilde)]) {
    const o = node('option');
    o.value = dir;
    dl.appendChild(o);
  }
  folder.setAttribute('list', 'pf-dirs');
  form.appendChild(dl);
  field('History folder', folder, data.unlinkedDirs.length
    ? `Found history not linked to a provider: ${data.unlinkedDirs.map(tilde).join(', ')}`
    : 'A separate folder keeps this provider’s chats and login apart.');
  folder.addEventListener('input', () => (draft.configDir = folder.value));

  const share = node('input');
  share.type = 'checkbox';
  share.checked = draft.shareConnectors;
  share.addEventListener('change', () => (draft.shareConnectors = share.checked));
  field('Use the same connectors and plugins as ~/.claude', share);

  const typeBox = node('div', 'pf-type');
  form.appendChild(typeBox);

  function renderTypeFields() {
    typeBox.innerHTML = '';
    const into = (labelText, input, hint) => {
      const wrap = node('label', 'pf-field');
      const l = node('span', 'pf-label');
      l.textContent = labelText;
      wrap.append(l, input);
      if (hint) {
        const hh = node('span', 'pf-hint');
        hh.textContent = hint;
        wrap.appendChild(hh);
      }
      typeBox.appendChild(wrap);
    };
    if (draft.type === 'claude-ai') {
      const p = node('p', 'pf-hint');
      p.textContent = 'Uses the Claude Code login stored in the history folder. Sign in once in Terminal.';
      typeBox.appendChild(p);
      if (!isNew) {
        const signIn = node('button', 'btn btn-sm');
        signIn.textContent = 'Sign in…';
        signIn.addEventListener('click', async () => {
          const r = await bridge.providerSignIn({ id: draft.id });
          if (r.ok) p.textContent = `Opened Terminal: ${r.command}. Come back once it says you are signed in.`;
        });
        typeBox.appendChild(signIn);
      }
    }
    for (const spec of PROVIDER_FIELDS[draft.type] || []) {
      if (spec.secret) {
        const i = text('', draft.hasStoredSecret ? '•••••• stored — leave empty to keep' : spec.placeholder, 'password');
        i.autocomplete = 'off';
        i.addEventListener('input', () => (secret = i.value));
        into(spec.label, i);
        if (draft.hasStoredSecret) {
          const c = node('input');
          c.type = 'checkbox';
          c.addEventListener('change', () => (clearSecret = c.checked));
          into('Remove the stored secret', c);
        }
      } else if (spec.check) {
        const c = node('input');
        c.type = 'checkbox';
        c.checked = Boolean(draft.fields[spec.key]);
        c.addEventListener('change', () => (draft.fields[spec.key] = c.checked));
        into(spec.label, c);
      } else if (spec.top) {
        const i = text(draft[spec.key], spec.placeholder);
        i.addEventListener('input', () => (draft[spec.key] = i.value));
        into(spec.label, i);
      } else {
        const i = spec.area ? node('textarea', 'input') : text('', spec.placeholder);
        if (spec.area) {
          i.rows = 2;
          i.placeholder = spec.placeholder;
        }
        i.value = draft.fields[spec.key] || '';
        i.addEventListener('input', () => (draft.fields[spec.key] = i.value));
        into(spec.label, i);
      }
    }
    if (draft.type !== 'claude-ai') {
      const models = node('details', 'pf-models');
      const s = node('summary');
      s.textContent = 'Model names (optional)';
      models.appendChild(s);
      // Gateways and clouds rename models (a vendor prefix, a version suffix).
      // A pattern fills all three tiers at once from the current Claude ids.
      const patternWrap = node('div', 'pf-pattern');
      const pattern = text('', 'e.g. myvendor-{model}  or  {model}-v1');
      const fill = node('button', 'btn btn-sm');
      fill.textContent = 'Fill';
      const preview = node('span', 'pf-hint');
      const show = () => {
        const p = pattern.value.trim();
        preview.textContent = p.includes('{model}')
          ? `Sonnet → ${p.replace('{model}', CURRENT_MODEL_IDS.sonnet)}`
          : 'Use {model} where the Claude model id goes, e.g. claude-sonnet-5-5.';
      };
      pattern.addEventListener('input', show);
      fill.addEventListener('click', (e) => {
        e.preventDefault();
        const p = pattern.value.trim();
        if (!p.includes('{model}')) return show();
        for (const tier of ['opus', 'sonnet', 'haiku']) {
          // Keep a context marker such as [1m] that was on the old name.
          const marker = /\[[^\]]+\]$/.exec(draft.fields[`${tier}Model`] || '')?.[0] || '';
          draft.fields[`${tier}Model`] = p.replace('{model}', CURRENT_MODEL_IDS[tier]) + marker;
        }
        if (!draft.fields.model) draft.fields.model = draft.fields.sonnetModel;
        renderTypeFields();
      });
      show();
      const pl = node('span', 'pf-label');
      pl.textContent = 'Name pattern';
      const row = node('div', 'pf-row');
      row.append(pattern, fill);
      patternWrap.append(pl, row, preview);
      models.appendChild(patternWrap);
      for (const spec of MODEL_FIELDS) {
        const wrap = node('label', 'pf-field');
        const l = node('span', 'pf-label');
        l.textContent = spec.label;
        const i = text(draft.fields[spec.key], spec.placeholder || '');
        i.addEventListener('input', () => (draft.fields[spec.key] = i.value));
        wrap.append(l, i);
        models.appendChild(wrap);
      }
      if (MODEL_FIELDS.some((m) => draft.fields[m.key])) models.open = true;
      typeBox.appendChild(models);
    }
  }
  renderTypeFields();

  const error = node('div', 'pf-error');
  const actions = node('div', 'pf-actions');
  const importBtn = node('button', 'btn btn-ghost btn-sm');
  importBtn.textContent = 'Import from env file…';
  importBtn.title = 'Fill fields from a KEY=VALUE file, such as an existing shell setup. Secrets in it are not read.';
  importBtn.addEventListener('click', async () => {
    const r = await bridge.importProviderEnv();
    if (!r.ok) return;
    Object.assign(draft.fields, r.fields);
    if (r.keychainItem && !draft.keychainItem) draft.keychainItem = r.keychainItem;
    renderTypeFields();
    error.textContent = `Filled ${Object.keys(r.fields).length} field(s). Check them, then save.`;
  });
  const spacer = node('div', 'spacer');
  const del = node('button', 'btn btn-ghost btn-sm danger');
  del.textContent = 'Delete';
  del.hidden = isNew;
  del.addEventListener('click', async () => {
    const ok = await askConfirm(`Delete ${draft.label}?`, 'Its history folder and chats stay on disk; only this provider entry goes.', 'Delete provider');
    if (!ok) return;
    const r = await bridge.deleteProvider({ id: draft.id });
    if (!r.ok) return (error.textContent = r.error);
    await reloadProfiles();
    openProviders();
  });
  const save = node('button', 'btn btn-accent btn-sm');
  save.textContent = isNew ? 'Add provider' : 'Save';
  save.addEventListener('click', async () => {
    const payload = { ...draft, ...(clearSecret ? { secret: '' } : secret ? { secret } : {}) };
    delete payload.hasStoredSecret;
    const r = await bridge.saveProvider(payload);
    if (!r.ok) return (error.textContent = `${r.error}${r.remedy ? ' ' + r.remedy : ''}`);
    onSaved(r.id);
  });
  actions.append(importBtn, spacer, del, save);
  form.append(error, actions);
}

/** Re-read providers and their health after the setup screen changed them. */
async function reloadProfiles() {
  const boot = await bridge.bootstrap();
  state.profiles = boot.profiles;
  if (!providerOf(state.profileId)) state.profileId = state.profiles.find((p) => p.ok)?.id || state.profiles[0]?.id || null;
  renderProfileSwitch();
  state.sidebarSig = '';
  await refreshSessions();
}

function renderProfileSwitch() {
  dom.profileSwitch.innerHTML = '';
  for (const profile of state.profiles) {
    const button = node('button');
    button.textContent = profile.label;
    if (profile.id === state.profileId) button.classList.add('active');
    if (!profile.ok) {
      button.classList.add('unavailable');
      button.title = `${profile.reason}${profile.remedy ? '\n' + profile.remedy : ''}`;
    } else {
      button.title = `Config: ${tilde(profile.configDir)}`;
    }
    button.addEventListener('click', () => selectProfile(profile));
    dom.profileSwitch.appendChild(button);
  }
  const manage = node('button', 'manage-providers');
  manage.textContent = '⚙︎';
  manage.title = 'Set up providers (⌘,)';
  manage.setAttribute('aria-label', 'Set up providers');
  manage.addEventListener('click', () => openProviders(state.profileId));
  dom.profileSwitch.appendChild(manage);
  const active = state.profiles.find((p) => p.id === state.profileId);
  dom.envBackend.textContent = active ? active.label : '';
}

async function selectProfile(profile) {
  if (profile.id === state.profileId) return;
  if (!profile.ok) return showBanner(profile.reason, profile.remedy);

  state.profileId = profile.id;
  state.models = [];
  renderModelPicker();
  renderProfileSwitch();
  clearBanner();
  await bridge.setPrefs({ lastProfile: profile.id });
  await newChat({ keepFolder: true, notice: `Switched to ${profile.label}. New chat started.` });
}

async function setCwd(dir) {
  state.cwd = dir;
  dom.cwdText.textContent = tilde(dir);
  dom.cwdBtn.title = dir;
  dom.slCwd.textContent = tilde(dir);
  await refreshEnv();
}

async function refreshEnv() {
  const info = await bridge.envInfo({ cwd: state.cwd });
  if (!info.ok) return;
  state.env = info;
  const atHome = info.projectRoot === state.home;
  dom.envProject.textContent = atHome
    ? 'Home folder'
    : info.worktreeName
      ? `${info.projectName} ⟩ ${info.worktreeName}`
      : info.projectName;
  dom.envParent.textContent = atHome ? '~' : tilde(info.parentDir);
  dom.envBranch.textContent = info.branch || 'not a git repo';
  dom.slBranch.textContent = info.branch ? `⑂ ${info.branch}` : '';
}

/* ------------------------------- panel ------------------------------- */

/** Fixed colours per context category, so the bar and list always agree. */
const CTX_COLORS = {
  Messages: '#5b8def',
  'MCP tools': '#d97757',
  'System tools': '#5bb98c',
  'System prompt': '#8d8578',
  Skills: '#8d8578',
  'Memory files': '#8d8578',
  'MCP server instructions': '#8d8578',
  'Since last update': '#9b7fd4',
  'Autocompact buffer': '#4a4740',
  'Free space': '#3a3832',
};
const ctxColor = (row) =>
  CTX_COLORS[row.name] || (row.kind === 'free' ? '#3a3832' : row.kind === 'buffer' ? '#4a4740' : '#7a746c');

function renderContextUsage() {
  const usage = state.contextUsage;
  if (!usage || usage.error) {
    dom.ctxPct.textContent = '—';
    dom.ctxTokens.textContent = usage?.error ? 'unavailable' : '';
    dom.ctxBar.innerHTML = '';
    dom.ctxList.innerHTML = `<div class="panel-empty">${escapeHtml(usage?.error || 'Start a chat to measure context.')}</div>`;
    dom.ctxUntil.textContent = '';
    dom.slCtx.textContent = '—';
    dom.slMeter.firstElementChild.style.width = '0%';
    return;
  }

  // The SDK reports these in camelCase; the snake_case spelling is kept as a
  // fallback in case an older agent-sdk is installed.
  const max = usage.rawMaxTokens ?? usage.raw_max_tokens ?? usage.maxTokens ?? usage.max_tokens ?? 1;
  const total = usage.totalTokens ?? usage.total_tokens ?? 0;
  const pct = typeof usage.percentage === 'number' ? usage.percentage : Math.round((total / max) * 100);
  dom.ctxPct.textContent = `${pct}% used`;
  dom.ctxTokens.textContent = `${formatTokens(total)} / ${formatTokens(max)}`;
  if (usage.model && !state.model) state.model = usage.model;

  const rows = (usage.categories || []).filter((r) => r.tokens > 0);
  dom.ctxBar.innerHTML = '';
  for (const row of rows) {
    const seg = node('span');
    seg.style.width = `${Math.max(0, (row.tokens / max) * 100)}%`;
    seg.style.background = ctxColor(row);
    seg.title = `${row.name}: ${formatTokens(row.tokens)}`;
    dom.ctxBar.appendChild(seg);
  }

  dom.ctxList.innerHTML = '';
  for (const row of rows) {
    const item = node('div', 'ctx-item');
    const swatch = node('span', 'ctx-swatch');
    swatch.style.background = ctxColor(row);
    const name = node('span', 'ctx-name');
    name.textContent = row.name;
    const tok = node('span', 'ctx-tok');
    tok.textContent = formatTokens(row.tokens);
    const share = node('span', 'ctx-share');
    share.textContent = `${((row.tokens / max) * 100).toFixed(1)}%`;
    item.append(swatch, name, tok, share);
    dom.ctxList.appendChild(item);
  }

  const free = (usage.categories || []).find((r) => r.kind === 'free');
  dom.ctxUntil.textContent = free ? `${formatTokens(free.tokens)} until auto-compact` : '';

  dom.slCtx.textContent = `${pct}%`;
  dom.slMeter.firstElementChild.style.width = `${Math.min(100, pct)}%`;
  dom.slMeter.classList.toggle('warn', pct >= 70 && pct < 90);
  dom.slMeter.classList.toggle('bad', pct >= 90);
}

async function refreshContextUsage(detail = 'summary') {
  // Asking for the numbers is itself a reason to attach to the session, so the
  // refresh button reports real usage instead of telling you to start a chat.
  if (!state.conversationId && !(await ensureConversation())) {
    state.contextUsage = null;
    return renderContextUsage();
  }
  const result = await bridge.getContextUsage({ conversationId: state.conversationId, detail });
  state.contextUsage = result.ok ? result.usage : { error: result.error };
  renderContextUsage();
  renderStatusLine();
  maybeNudgeCompact();
}

/** Context share at which a chat is offered a compaction. */
const COMPACT_AT = 80;

function contextPercent() {
  const usage = state.contextUsage;
  if (!usage || usage.error) return null;
  if (typeof usage.percentage === 'number') return usage.percentage;
  const max = usage.maxTokens ?? usage.max_tokens;
  const total = usage.totalTokens ?? usage.total_tokens;
  return max && typeof total === 'number' ? Math.round((total / max) * 100) : null;
}

/**
 * A long chat re-sends its whole history every turn. Past COMPACT_AT percent,
 * offer the two cheap ways out once: compact with steering, or start fresh.
 */
function maybeNudgeCompact() {
  const pct = contextPercent();
  if (pct === null || pct < COMPACT_AT || state.nudged || state.busy) return;
  state.nudged = true;
  const card = node('div', 'notice nudge');
  const text = node('span');
  text.textContent = `This chat uses ${pct}% of its context, so every turn re-sends a lot. Compact it, or start a new chat for a new task.`;
  const compactNow = node('button', 'btn btn-sm btn-accent');
  compactNow.textContent = 'Compact now';
  compactNow.addEventListener('click', () => {
    card.remove();
    compactChat();
  });
  const fresh = node('button', 'btn btn-sm');
  fresh.textContent = 'New chat';
  fresh.addEventListener('click', () => newChat({ keepFolder: true }));
  card.append(text, compactNow, fresh);
  appendTurn(MAIN_LANE, card);
}

async function compactChat() {
  if (!state.conversationId || state.busy) return;
  const result = await bridge.compact({ conversationId: state.conversationId });
  if (result.ok) {
    setBusy(true);
    addNotice('Compacting session…');
  }
}

/* ------------------------- model and effort ------------------------- */

function renderModelPicker() {
  const select = dom.modelSelect;
  const current = state.chosenModel || '';
  select.innerHTML = '';
  const def = node('option');
  def.value = '';
  def.textContent = 'Default model';
  if (state.model) def.title = `Your CLI setting, now ${state.model}`;
  select.appendChild(def);
  // The SDK lists its own "default" entry; ours already stands for it.
  const offered = state.models.filter((m) => m.value !== 'default');
  const known = offered.length ? offered : current ? [{ value: current, label: current }] : [];
  for (const m of known) {
    const opt = node('option');
    opt.value = m.value;
    // On a gateway or cloud, show the provider's own name for the model too.
    const real = m.resolved && m.resolved !== m.value && !m.label.includes(m.resolved) ? m.resolved : '';
    opt.textContent = real ? `${m.label} · ${real}` : m.label;
    opt.title = [m.description, real].filter(Boolean).join('\n');
    select.appendChild(opt);
  }
  select.value = current;

  // Only the effort levels the chosen model accepts, so Haiku is never sent `max`.
  const model = state.models.find((m) => m.value === current);
  const allowed = model && model.efforts.length ? new Set(model.efforts) : null;
  for (const opt of dom.effortSelect.options) {
    opt.hidden = Boolean(opt.value && allowed && !allowed.has(opt.value));
  }
  if (state.effort && allowed && !allowed.has(state.effort)) state.effort = null;
  dom.effortSelect.value = state.effort || '';
}

async function loadModels() {
  const current = state.activeProfileId || state.profileId;
  // Each provider has its own list; reload after a switch instead of showing the last one's.
  if (!state.conversationId || (state.models.length && state.modelsFor === current)) return;
  const result = await bridge.listModels({ conversationId: state.conversationId });
  if (result.ok && result.models.length) {
    state.modelsFor = state.activeProfileId || state.profileId;
    state.models = result.models;
    renderModelPicker();
  }
}

async function chooseModel({ model, effort }) {
  if (model !== undefined) state.chosenModel = model || null;
  if (effort !== undefined) state.effort = effort || null;
  renderModelPicker();
  bridge.setPrefs({ model: state.chosenModel, effort: state.effort });
  if (state.conversationId) {
    await bridge.setModel({
      conversationId: state.conversationId,
      ...(model !== undefined ? { model: state.chosenModel } : {}),
      ...(effort !== undefined ? { effort: state.effort } : {}),
    });
  }
}

const STATUS_CLASS = (status) => {
  const s = String(status || '').toLowerCase();
  if (s.includes('connect') && !s.includes('need')) return 'connected';
  if (s.includes('fail') || s.includes('error')) return 'failed';
  // "needs authentication" is actionable, not merely in progress.
  if (s.includes('auth')) return 'needs-auth';
  if (s.includes('pend') || s.includes('need')) return 'pending';
  return '';
};

/**
 * Connectors a chat has switched off, by chat key; `new` holds the set new
 * chats start with. Every connector loaded is tool definitions in the context
 * of every turn, so a chat that needs two of fifteen should load two.
 */
const offKey = () => (state.activeSessionId ? `${state.activeProfileId || state.profileId}:${state.activeSessionId}` : 'new');
// A chat with no session id yet keeps its choices under `pending`, moved to
// its real key at init, so they never overwrite the default for new chats.
const choiceKey = () => (offKey() === 'new' ? 'pending' : offKey());
const offSet = (key = choiceKey()) => new Set(state.mcpOff[key] || state.mcpOff.new || []);

async function setConnector(name, enabled) {
  const key = choiceKey();
  const off = offSet(key);
  if (enabled) off.delete(name);
  else off.add(name);
  state.mcpOff[key] = [...off];
  bridge.setPrefs({ mcpOff: state.mcpOff });
  if (state.conversationId) await bridge.toggleMcp({ conversationId: state.conversationId, name, enabled });
  renderConnectors();
  refreshConnectors();
}

/** Apply this chat's switched-off connectors once it is attached. */
async function applyConnectorChoices() {
  if (!state.conversationId) return;
  for (const name of offSet()) await bridge.toggleMcp({ conversationId: state.conversationId, name, enabled: false });
}

function renderConnectors() {
  dom.connectors.innerHTML = '';
  if (!state.connectors.length) {
    dom.connectors.innerHTML = '<div class="panel-empty">Start a chat to see connectors.</div>';
    return;
  }
  const off = offSet();
  for (const server of state.connectors) {
    const row = node('div', 'panel-row');
    const glyph = node('span', 'glyph');
    glyph.textContent = (server.name || '?').slice(0, 1).toUpperCase();
    const value = node('span', 'value');
    value.textContent = server.name;
    const disabled = off.has(server.name);
    const chip = node('span', `status-chip ${disabled ? '' : STATUS_CLASS(server.status)}`);
    chip.textContent = disabled ? 'off' : server.status || 'unknown';
    const sw = node('button', `switch switch-sm${disabled ? '' : ' on'}`);
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(!disabled));
    sw.setAttribute('aria-label', `${server.name} on in this chat`);
    sw.title = 'On or off for this chat. Switching mid-chat re-sends the tool list uncached once.';
    sw.addEventListener('click', () => setConnector(server.name, disabled));
    row.append(glyph, value, chip, sw);
    row.classList.toggle('dim', disabled);
    row.title = server.source ? `${server.name} (${server.source})` : server.name;
    dom.connectors.appendChild(row);
  }
  const foot = node('div', 'connector-foot');
  const remember = node('button', 'link-btn');
  remember.textContent = 'Use these for new chats';
  remember.title = 'New chats start with the same connectors switched off as this one';
  remember.addEventListener('click', () => {
    state.mcpOff.new = [...off];
    bridge.setPrefs({ mcpOff: state.mcpOff });
    remember.textContent = 'Saved for new chats';
  });
  const count = node('span', 'muted small');
  count.textContent = `${state.connectors.length - off.size} of ${state.connectors.length} on`;
  foot.append(count, remember);
  dom.connectors.appendChild(foot);
}

async function refreshConnectors() {
  if (!state.conversationId && !(await ensureConversation())) return;
  const result = await bridge.getMcpStatus({ conversationId: state.conversationId });
  if (!result.ok || !Array.isArray(result.servers) || !result.servers.length) return;
  state.connectors = result.servers.map((s) =>
    typeof s === 'string' ? { name: s, status: 'unknown' } : { name: s.name, status: s.status, source: s.source },
  );
  renderConnectors();
}

function renderBackgroundTasks() {
  dom.bgTasks.innerHTML = '';
  if (!state.bgTasks.length) {
    dom.bgTasks.innerHTML = '<div class="panel-empty">None running.</div>';
    return;
  }
  for (const task of state.bgTasks) {
    const row = node('div', 'panel-row');
    const glyph = node('span', 'glyph');
    glyph.textContent = '◇';
    const value = node('span', 'value');
    value.textContent = task.description || task.taskType;
    const trail = node('span', 'trail');
    trail.textContent = task.subagentType || task.taskType || '';
    row.append(glyph, value, trail);
    dom.bgTasks.appendChild(row);
  }
}

function addOutput(file) {
  if (state.outputs.includes(file)) return;
  state.outputs.unshift(file);
  renderOutputs();
}

function renderOutputs() {
  dom.outputs.innerHTML = '';
  if (!state.outputs.length) {
    dom.outputs.innerHTML = '<div class="panel-empty">Files Claude writes appear here.</div>';
    return;
  }
  for (const file of state.outputs.slice(0, 40)) {
    const row = node('div', 'panel-row');
    const glyph = node('span', 'glyph');
    glyph.textContent = /\.(md|txt)$/i.test(file) ? '▤' : '◇';
    const value = node('span', 'value');
    value.textContent = file.split('/').pop();
    const trail = node('span', 'trail action');
    trail.textContent = 'reveal';
    trail.addEventListener('click', () => bridge.reveal({ target: file }));
    row.append(glyph, value, trail);
    row.title = tilde(file);
    dom.outputs.appendChild(row);
  }
}

/* ---------------------------- status line ---------------------------- */

/* ------------------------------- spend ------------------------------- */

const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Add one turn's cost and tokens to today's total; keep 60 days. */
function recordSpend(usd, usage) {
  if (!(usd > 0)) return;
  const today = dayKey();
  const day = state.spend[today] || { usd: 0, turns: 0, input: 0, output: 0 };
  day.usd += usd;
  day.turns += 1;
  day.input += (usage?.input_tokens || 0) + (usage?.cache_read_input_tokens || 0) + (usage?.cache_creation_input_tokens || 0);
  day.output += usage?.output_tokens || 0;
  state.spend[today] = day;
  const cutoff = dayKey(new Date(Date.now() - 60 * 86400000));
  for (const key of Object.keys(state.spend)) if (key < cutoff) delete state.spend[key];
  bridge.setPrefs({ spend: state.spend });
}

const money = (usd) => (usd >= 100 ? `$${usd.toFixed(0)}` : usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`);

/** This chat, today, 7 and 30 days, and a bar per day for the last week. */
function renderSpend() {
  dom.spend.innerHTML = '';
  const sum = (days) => {
    let usd = 0;
    let turns = 0;
    for (let i = 0; i < days; i += 1) {
      const d = state.spend[dayKey(new Date(Date.now() - i * 86400000))];
      if (d) {
        usd += d.usd;
        turns += d.turns;
      }
    }
    return { usd, turns };
  };
  const rows = [
    ['This chat', { usd: state.totalCost, turns: null }],
    ['Today', sum(1)],
    ['Last 7 days', sum(7)],
    ['Last 30 days', sum(30)],
  ];
  for (const [label, { usd, turns }] of rows) {
    const row = node('div', 'spend-row');
    const name = node('span', 'spend-label');
    name.textContent = label;
    const value = node('span', 'spend-value');
    value.textContent = money(usd || 0);
    if (turns) value.title = `${turns} turn${turns === 1 ? '' : 's'}`;
    row.append(name, value);
    dom.spend.appendChild(row);
  }

  const week = [];
  for (let i = 6; i >= 0; i -= 1) {
    const date = new Date(Date.now() - i * 86400000);
    week.push({ date, usd: state.spend[dayKey(date)]?.usd || 0 });
  }
  const top = Math.max(...week.map((d) => d.usd));
  if (top > 0) {
    const bars = node('div', 'spend-bars');
    for (const day of week) {
      const col = node('div', 'spend-col');
      const bar = node('span', 'spend-bar');
      bar.style.height = `${Math.max(2, Math.round((day.usd / top) * 100))}%`;
      col.title = `${day.date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}: ${money(day.usd)}`;
      const lab = node('span', 'spend-day');
      lab.textContent = day.date.toLocaleDateString(undefined, { weekday: 'narrow' });
      col.append(bar, lab);
      bars.appendChild(col);
    }
    dom.spend.appendChild(bars);
  }
}

function renderStatusLine() {
  dom.slDot.className = `status-dot ${state.busy ? 'busy' : state.conversationId ? 'live' : ''}`;
  dom.slState.textContent = state.busy ? 'working' : state.conversationId ? 'ready' : 'idle';
  dom.slModel.textContent = state.model || '—';
  dom.slTools.textContent = state.toolCount == null ? '—' : String(state.toolCount);
  dom.slCost.textContent = `$${state.totalCost.toFixed(4)}`;
  dom.envModel.textContent = state.model || '—';
  dom.composerModel.textContent = state.model || '';
}

/* ------------------------------- theme ------------------------------- */

/** Disclosure chevron; CSS rotates it rather than swapping the glyph. */
const CARET_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor"' +
  ' stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9 5.5 15.5 12 9 18.5"/></svg>';

const SYSTEM_DARK = window.matchMedia('(prefers-color-scheme: dark)');

/** What the window actually looks like right now, which is what the button toggles. */
const appearance = () => (state.theme === 'system' ? (SYSTEM_DARK.matches ? 'dark' : 'light') : state.theme);
/*
 * Line-art theme icons rather than typographic glyphs: a crescent for dark, a
 * rayed sun for light, and a half-filled disc for "follow system". They are
 * inline SVG stroked in `currentColor`, so each one tracks the theme it is
 * sitting in instead of needing a second set of assets.
 */
const THEME_ART = {
  dark: '<path d="M20.4 14.3A8.6 8.6 0 0 1 9.7 3.6a8.6 8.6 0 1 0 10.7 10.7z"/>',
  light:
    '<circle cx="12" cy="12" r="4.1"/>' +
    '<path d="M12 2.9v2M12 19.1v2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M2.9 12h2M19.1 12h2M5.6 18.4 7 17M17 7l1.4-1.4"/>',
  system:
    '<circle cx="12" cy="12" r="8.4"/>' +
    '<path d="M12 3.6a8.4 8.4 0 0 0 0 16.8z" fill="currentColor" stroke="none"/>',
};

function themeIcon(theme) {
  return (
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"' +
    ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    THEME_ART[theme] +
    '</svg>'
  );
}

function applyTheme(theme) {
  state.theme = theme;
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  dom.themeBtn.innerHTML = themeIcon(theme);
  const now = appearance();
  dom.themeBtn.title =
    `${theme === 'system' ? `Following system (${now})` : `Theme: ${theme}`}` +
    ` · click for ${now === 'dark' ? 'light' : 'dark'} (⌘⇧L)`;
}

/*
 * A straight two-state toggle, on what you can see rather than on the stored
 * setting. Cycling system → dark → light meant one of the three clicks changed
 * nothing whenever "system" already resolved to the theme you were looking at,
 * so going from light to dark took two clicks. "Follow system" is still
 * available, from the View menu, where it cannot sit in the click path.
 */
function toggleTheme() {
  setTheme(appearance() === 'dark' ? 'light' : 'dark');
}

function followSystemTheme() {
  setTheme('system');
}

function setTheme(theme) {
  applyTheme(theme);
  bridge.setPrefs({ theme });
}

// Following the system means tracking it live, icon included.
SYSTEM_DARK.addEventListener('change', () => {
  if (state.theme === 'system') applyTheme('system');
});

/* ------------------------- conversation control ------------------------- */

function showBanner(text, remedy) {
  dom.banner.innerHTML = '';
  const line = node('div');
  line.textContent = text;
  dom.banner.appendChild(line);
  if (remedy) {
    const hint = node('div', 'remedy');
    hint.textContent = remedy;
    dom.banner.appendChild(hint);
  }
  dom.banner.hidden = false;
}

function clearBanner() {
  dom.banner.hidden = true;
  dom.banner.innerHTML = '';
}

function setBusy(busy) {
  state.busy = busy;
  dom.sendBtn.hidden = busy;
  dom.stopBtn.hidden = !busy;
  dom.statusHint.textContent = busy
    ? 'Working… Enter queues a message · ⌘. to stop'
    : 'Enter to send · Shift+Enter for a new line';
  if (!busy) state.queuedCount = 0;
  renderStatusLine();
}

async function newChat({ keepFolder = true, notice } = {}) {
  await leaveCurrent();
  state.conversationId = null;
  state.pendingResume = null;
  state.activeSessionId = null;
  state.activeProfileId = null;
  state.outputs = [];
  state.bgTasks = [];
  state.contextUsage = null;
  state.connectors = [];
  state.totalCost = 0;
  state.lastCost = 0;
  state.nudged = false;
  delete state.mcpOff.pending;
  state.model = null;
  state.toolCount = null;
  if (!keepFolder) await setCwd(state.home);
  clearMessages();
  setBusy(false);
  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
  renderSessions();
  if (notice) addNotice(notice);
  restoreDraft();
  dom.input.focus();
}

/** Open a stored chat: show its history and subsessions, resume on next send. */
/** Leaving a chat mid-reply stops that reply, so ask first. */
/** Leave the open chat: a running one keeps going in the background, an idle one is closed. */
async function leaveCurrent() {
  if (parkCurrentChat()) return;
  if (state.conversationId) {
    await bridge.disposeConversation({ conversationId: state.conversationId });
    state.conversationId = null;
  }
}

async function openSession(session) {
  if (state.conversationId && state.activeSessionId === session.sessionId && state.activeProfileId === session.profileId) return;
  const parked = findView((v) => v.saved.activeSessionId === session.sessionId && (v.saved.activeProfileId || v.saved.profileId) === session.profileId);
  if (parked) return resumeParked(parked);
  await leaveCurrent();
  state.lastCost = 0;
  state.totalCost = 0;
  state.nudged = false;
  renderSpend();
  clearMessages();
  clearBanner();
  setBusy(false);
  state.outputs = [];
  renderOutputs();

  state.profileId = session.profileId;
  state.activeProfileId = session.profileId;
  state.activeSessionId = session.sessionId;
  state.pendingResume = session.sessionId;
  restoreDraft();
  if (session.cwd) await setCwd(session.cwd);
  renderProfileSwitch();
  renderSessions();

  // The subagent index must exist before turns render, so Task cards can be
  // marked as subsessions as they are created.
  const [indexResult, transcriptResult] = await Promise.all([
    bridge.getSubagentIndex({ profileId: session.profileId, sessionId: session.sessionId }),
    bridge.getTranscript({ profileId: session.profileId, sessionId: session.sessionId }),
  ]);
  state.agentIndex = indexResult.ok ? indexResult.index : [];
  if (!transcriptResult.ok) return showBanner(transcriptResult.error, transcriptResult.remedy);

  renderTurns(transcriptResult.turns, MAIN_LANE);
  attachKnownSubsessions();
  renderOrphanSubsessions();

  const subCount = state.agentIndex.length;
  addNotice(
    `End of saved history${subCount ? ` · ${subCount} subsession${subCount === 1 ? '' : 's'}` : ''} — send a message to continue.`,
  );
  autoScroll(true);
  pinToBottom();
  dom.input.focus();

  // Attach to the session now rather than on the first send. Resuming only
  // replays the transcript — it costs no tokens — but it is what makes the
  // model, tool count, connectors and context usage real instead of blank.
  if (await ensureConversation()) {
    refreshContextUsage('summary');
    refreshConnectors();
    renderStatusLine();
  }
  // The tool list only reaches the live stream at the start of a turn, so until
  // one runs take the count from what this session last recorded.
  if (state.toolCount == null) {
    const tools = await bridge.getToolCount({ profileId: session.profileId, sessionId: session.sessionId });
    if (tools.ok && tools.count && state.toolCount == null) {
      state.toolCount = tools.count;
      renderStatusLine();
    }
  }
}

async function ensureConversation() {
  if (state.conversationId) return true;
  const result = await bridge.startConversation({
    profileId: state.profileId,
    cwd: state.cwd,
    resume: state.pendingResume || undefined,
    permissionMode: state.permissionMode,
    model: state.chosenModel || undefined,
    effort: state.effort || undefined,
  });
  if (!result.ok) {
    showBanner(result.error, result.remedy);
    return false;
  }
  state.conversationId = result.conversationId;
  state.activeProfileId = state.profileId;
  if (result.cwd && result.cwd !== state.cwd) await setCwd(result.cwd);
  state.pendingResume = null;
  clearBanner();
  applyConnectorChoices();
  return true;
}

async function send() {
  const text = dom.input.value.trim();
  if (!text && !state.attachments.length) return;
  if (!(await ensureConversation())) return;
  // While Claude works, a message is queued: the CLI runs it as the next turn.
  const queued = state.busy;

  const result = await bridge.sendMessage({
    conversationId: state.conversationId,
    text,
    attachments: state.attachments.slice(),
  });
  // Show the message only once it is really on its way, so a failed send
  // leaves the text in the box instead of a bubble that went nowhere.
  if (!result.ok) return showBanner(result.error, result.remedy);
  addUserMessage(text || `(${state.attachments.length} attachment(s))`, MAIN_LANE);
  if (queued) {
    state.queuedCount += 1;
    const bubble = dom.messages.lastElementChild?.querySelector('.bubble-user');
    if (bubble) {
      bubble.classList.add('queued');
      bubble.title = 'Queued: runs when the current reply ends';
    }
  } else {
    startTurnGroup(MAIN_LANE);
  }
  saveDraft('');

  dom.input.value = '';
  resizeInput();
  state.attachments = [];
  renderAttachments();
  setBusy(true);
  autoScroll(true);
}

/* --------------------------- background chats --------------------------- */

// Everything that belongs to one open chat. Parking a chat moves these, and
// its transcript nodes, aside; returning to it puts them back and replays
// whatever arrived meanwhile through the normal event handler.
const VIEW_FIELDS = [
  'conversationId', 'activeSessionId', 'activeProfileId', 'profileId', 'cwd', 'pendingResume',
  'lanes', 'toolIndex', 'subsessions', 'pendingTasks', 'orphanCards', 'agentIndex',
  'busy', 'queuedCount', 'totalCost', 'lastCost', 'model', 'toolCount', 'contextUsage',
  'connectors', 'outputs', 'bgTasks', 'nudged', 'stopping', 'permissionMode', 'models', 'modelsFor',
];

const findView = (test) => [...state.views.values()].find(test) || null;

function currentTitle() {
  const s = state.sessionsByKey.get(`${state.activeProfileId || state.profileId}:${state.activeSessionId}`);
  return s?.title || dom.messages.querySelector('.bubble-user')?.textContent?.slice(0, 60) || 'New chat';
}

/** Move a running chat aside so the window can show another. Returns false when idle. */
function parkCurrentChat() {
  if (!state.conversationId || !state.busy) return false;
  const view = { saved: {}, buffered: [], status: 'working', title: currentTitle(), since: Date.now() };
  for (const field of VIEW_FIELDS) view.saved[field] = state[field];
  view.nodes = [...dom.messages.childNodes].filter((n) => n !== dom.emptyState);
  for (const n of view.nodes) n.remove();
  state.views.set(state.conversationId, view);
  // Fresh containers for whatever opens next; the parked chat keeps its own.
  state.conversationId = null;
  state.lanes = new Map();
  state.toolIndex = new Map();
  state.subsessions = new Map();
  state.pendingTasks = new Map();
  state.orphanCards = new Map();
  state.agentIndex = [];
  state.queuedCount = 0;
  state.busy = false;
  updateBadge();
  return true;
}

/** Return to a parked chat: its transcript, its panels, then what it did meanwhile. */
async function resumeParked(view) {
  await leaveCurrent();
  clearMessages();
  dom.emptyState.hidden = true;
  for (const n of view.nodes) dom.messages.appendChild(n);
  for (const field of VIEW_FIELDS) state[field] = view.saved[field];
  state.views.delete(view.saved.conversationId);
  dom.permissionMode.value = state.permissionMode;
  if (state.cwd) await setCwd(state.cwd);
  setBusy(state.busy);
  state.replayingBuffer = true;
  try {
    for (const event of view.buffered) handleConversationEvent(event);
  } finally {
    state.replayingBuffer = false;
  }
  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
  renderModelPicker();
  renderProfileSwitch();
  restoreDraft();
  updateBadge();
  renderSessions();
  autoScroll(true);
  pinToBottom(600);
}

/** An event for a chat that is not on screen: keep it, and say if it needs you. */
function bufferEvent(view, event) {
  view.buffered.push(event);
  const s = view.saved;
  if (event.kind === 'init') s.activeSessionId = event.sessionId;
  if (event.kind === 'permission-request') {
    view.status = 'needs-you';
    notify('Claude needs your OK', `${view.title}: ${event.toolName}`, view);
  } else if (event.kind === 'turn-end') {
    if (typeof event.costUsd === 'number') {
      recordSpend(Math.max(0, event.costUsd - (s.lastCost || 0)), event.usage);
      renderSpend();
      event.spent = true;
    }
    if (s.queuedCount > 0) {
      s.queuedCount -= 1;
    } else {
      view.status = event.isError ? 'error' : 'done';
      s.busy = false;
      notify(event.isError ? 'Reply stopped with an error' : 'Reply finished', view.title, view);
    }
  } else if (event.kind === 'error' || event.kind === 'closed') {
    view.status = event.kind === 'error' ? 'error' : view.status === 'working' ? 'done' : view.status;
    s.busy = false;
  }
  updateBadge();
  renderSessions();
}

function routeConversationEvent(event) {
  if (state.conversationId && event.conversationId === state.conversationId) return handleConversationEvent(event);
  const view = state.views.get(event.conversationId);
  if (view) return bufferEvent(view, event);
  // Nothing on screen yet: notices sent while a chat is starting.
  if (!state.conversationId) handleConversationEvent(event);
}

const VIEW_STATUS = {
  working: 'Working…',
  'needs-you': 'Needs your OK',
  done: 'Finished',
  error: 'Stopped with an error',
};

/** The sidebar's "In the background" rows, above everything else. */
function renderBackgroundChats() {
  if (!state.views.size) return;
  sectionHeader('In the background');
  for (const view of state.views.values()) {
    const row = node('button', `bg-chat ${view.status}`);
    const dot = node('span', 'bg-dot');
    const title = node('span', 'bg-title');
    title.textContent = view.title;
    const status = node('span', 'bg-status');
    status.textContent = VIEW_STATUS[view.status] || view.status;
    const close = node('span', 'bg-close');
    close.textContent = '✕';
    close.title = view.status === 'working' ? 'Stop and close this chat' : 'Close this chat';
    close.setAttribute('role', 'button');
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeParked(view);
    });
    row.append(dot, title, close, status);
    row.title = `${view.title}\n${status.textContent} · started ${relativeTime(view.since)}`;
    row.addEventListener('click', () => resumeParked(view));
    dom.sessionList.appendChild(row);
  }
}

/**
 * Close a background chat: its CLI and everything that CLI started are
 * stopped, and its transcript nodes are let go. Its history stays on disk.
 */
async function closeParked(view) {
  if (view.status === 'working') {
    const ok = await askConfirm('Stop this chat?', `"${view.title}" is still working. Closing stops it; its history so far is saved.`, 'Stop and close');
    if (!ok) return;
  }
  state.views.delete(view.saved.conversationId);
  view.nodes = [];
  view.buffered = [];
  await bridge.disposeConversation({ conversationId: view.saved.conversationId });
  updateBadge();
  renderSessions();
}

/** Dock badge: background chats that finished or need you. */
function updateBadge() {
  const waiting = [...state.views.values()].filter((v) => v.status !== 'working').length;
  bridge.setBadge({ text: waiting ? String(waiting) : '' });
}

function notify(title, body, view = null) {
  try {
    const n = new Notification(title, { body, silent: false });
    n.onclick = () => {
      bridge.focusWindow();
      if (view && state.views.has(view.saved.conversationId)) resumeParked(view);
    };
  } catch {
    /* notifications unavailable: the sidebar and badge still say it */
  }
}

/* ---------------------------- compressed archive ---------------------------- */

const bytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

async function refreshCompressed() {
  const r = await bridge.listCompressed();
  state.compressed = r.ok ? r.items : [];
}

/**
 * Compress chats you are done with: their transcripts shrink to about a third
 * and they leave Claude Code's and Claude Desktop's lists until restored.
 */
async function compressSessions(list, { confirm = true } = {}) {
  const items = list.filter((s) => !(state.activeSessionId === s.sessionId && state.conversationId));
  if (!items.length) return showBanner('Nothing to compress.', list.length ? 'Close the open chat first.' : 'Archive some chats first.');
  const size = items.reduce((n, s) => n + (s.fileSize || 0), 0);
  const ok = !confirm || await askConfirm(
    `Compress ${items.length} chat${items.length === 1 ? '' : 's'}?`,
    `Their transcripts${size ? ` (about ${bytes(size)})` : ''} are gzipped in place to roughly a third. They disappear from Claude Code and Claude Desktop until you restore them from Archived → Compressed. Each file is checked before its original is removed.`,
    'Compress',
  );
  if (!ok) return;
  showBanner(`Compressing ${items.length} chat${items.length === 1 ? '' : 's'}…`);
  const r = await bridge.compressChats({
    items: items.map((s) => ({ profileId: s.profileId, sessionId: s.sessionId, title: s.title, cwd: s.cwd, lastModified: s.lastModified })),
  });
  state.compressed = r.items || [];
  const done = r.results.filter((x) => x.ok);
  const failed = r.results.filter((x) => !x.ok);
  const saved = done.reduce((n, x) => n + (x.before - x.after), 0);
  showBanner(
    `Compressed ${done.length} chat${done.length === 1 ? '' : 's'}, freeing ${bytes(saved)}.`,
    failed.length ? `${failed.length} not compressed: ${failed[0].error}` : 'Find them under Archived → Compressed.',
  );
  state.sidebarSig = '';
  refreshSessions();
}

async function restoreCompressed(item) {
  showBanner(`Restoring "${item.title}"…`);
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
 * nothing unpushed, no chat running in them) are ticked; the rest say why not.
 */
async function openWorktrees() {
  const backdrop = node('div', 'providers-backdrop');
  const sheet = node('div', 'providers-sheet worktrees-sheet');
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());
  const head = node('div', 'providers-head');
  const h = node('h2');
  h.textContent = 'Clean up worktrees';
  const x = node('button', 'icon-btn');
  x.textContent = '✕';
  x.addEventListener('click', close);
  head.append(h, x);
  const sub = node('p', 'muted small');
  sub.textContent = 'Scanning the repos your chats used…';
  sheet.append(head, sub);

  const data = await bridge.scanWorktrees();
  if (!data.ok) return (sub.textContent = data.error);
  const removable = data.items.filter((i) => i.action !== 'keep');
  sub.textContent = data.items.length
    ? `${data.items.length} worktree${data.items.length === 1 ? '' : 's'} in ${data.repos} repo${data.repos === 1 ? '' : 's'}. ${removable.length} can go safely, freeing about ${bytes(data.removableBytes)}. Only clean worktrees whose commits are all on a remote are offered.`
    : 'No worktrees besides your main checkouts. Nothing to clean.';

  const picked = new Set(removable);
  const list = node('div', 'wt-list');
  const byRepo = new Map();
  for (const item of data.items) {
    if (!byRepo.has(item.repo)) byRepo.set(item.repo, []);
    byRepo.get(item.repo).push(item);
  }
  for (const [repo, items] of byRepo) {
    const label = node('div', 'session-group');
    label.textContent = tilde(repo);
    list.appendChild(label);
    for (const item of items.sort((a, b) => (a.action === 'keep') - (b.action === 'keep') || (b.size || 0) - (a.size || 0))) {
      const row = node('label', `wt-row ${item.action}`);
      const box = node('input');
      box.type = 'checkbox';
      box.checked = picked.has(item);
      box.disabled = item.action === 'keep';
      box.addEventListener('change', () => {
        if (box.checked) picked.add(item);
        else picked.delete(item);
        update();
      });
      const name = node('span', 'wt-name');
      name.textContent = item.path.includes('/.claude/worktrees/') ? item.path.split('/.claude/worktrees/')[1] : tilde(item.path);
      const meta = node('span', 'wt-meta');
      const bits = [item.branch || (item.detached ? 'detached' : ''), item.size ? bytes(item.size) : '', item.action === 'prune' ? 'folder already gone' : ''];
      if (item.chats.length) bits.push(`${item.chats.length} chat${item.chats.length === 1 ? '' : 's'}: ${item.chats[0].title}`);
      meta.textContent = bits.filter(Boolean).join(' · ');
      const why = node('span', 'wt-why');
      why.textContent = item.reasons.join(', ');
      row.append(box, name, meta, why);
      list.appendChild(row);
    }
  }
  sheet.appendChild(list);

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
    const ok = await askConfirm(
      `Remove ${items.length} worktree${items.length === 1 ? '' : 's'}?`,
      'Their folders are deleted with `git worktree remove` (never forced). Each is re-checked for unpushed commits first. Chat history is not touched.',
      'Remove worktrees',
    );
    if (!ok) return;
    go.disabled = true;
    go.textContent = 'Removing…';
    const r = await bridge.removeWorktrees({ items: items.map(({ repo, path, branch }) => ({ repo, path, branch })), deleteBranches: bbox.checked });
    if (!r.ok) return (sub.textContent = r.error);
    const done = r.results.filter((x) => x.ok).length;
    const failed = r.results.filter((x) => !x.ok);
    close();
    showBanner(
      `Removed ${done} worktree${done === 1 ? '' : 's'}.`,
      failed.length ? `${failed.length} kept: ${failed[0].error}` : 'Their chats keep their history; opening one runs from the nearest folder that still exists.',
    );
  });
  actions.append(branches, spacer, go);
  sheet.appendChild(actions);
}

/* ------------------------------- drafts ------------------------------- */

// What you were typing, per chat, so opening another chat and coming back
// does not lose it. Kept in localStorage: small, local, survives a restart.
const DRAFTS_KEY = 'ccd-drafts';
const draftKey = () => (state.activeSessionId ? `${state.activeProfileId || state.profileId}:${state.activeSessionId}` : 'new');

function readDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveDraft(text, key = draftKey()) {
  const drafts = readDrafts();
  if (text && text.trim()) drafts[key] = text;
  else delete drafts[key];
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
}

function restoreDraft() {
  dom.input.value = readDrafts()[draftKey()] || '';
  resizeInput();
}

/* ---------------------------- attachments ---------------------------- */

function renderAttachments() {
  dom.attachments.innerHTML = '';
  dom.attachments.hidden = !state.attachments.length;
  state.attachments.forEach((file, index) => {
    const chip = node('span', 'attachment');
    const label = node('span');
    label.textContent = file.split('/').pop();
    label.title = file;
    const remove = node('button');
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      state.attachments.splice(index, 1);
      renderAttachments();
    });
    chip.append(label, remove);
    dom.attachments.appendChild(chip);
  });
}

function addAttachments(paths) {
  for (const p of paths) if (p && !state.attachments.includes(p)) state.attachments.push(p);
  renderAttachments();
}

/* ------------------------------- events ------------------------------- */

function handleConversationEvent(event) {
  const lane = event.lane || MAIN_LANE;

  switch (event.kind) {
    case 'init':
      state.activeSessionId = event.sessionId;
      if (state.mcpOff.pending) {
        state.mcpOff[offKey()] = state.mcpOff.pending;
        delete state.mcpOff.pending;
        bridge.setPrefs({ mcpOff: state.mcpOff });
      }
      state.model = event.model;
      state.toolCount = event.toolCount;
      state.connectors = event.mcpServers || [];
      renderConnectors();
      renderStatusLine();
      renderModelPicker();
      loadModels();
      refreshSessions();
      refreshContextUsage();
      break;
    case 'task-started':
      // The card may not exist yet; remember it until the tool_use arrives.
      if (event.toolId) {
        if (state.toolIndex.has(event.toolId)) markAsSubsession(event.toolId, event);
        else state.pendingTasks.set(event.toolId, event);
      }
      break;
    case 'background-tasks':
      state.bgTasks = event.tasks || [];
      renderBackgroundTasks();
      break;
    case 'delta':
      addDelta(lane, event.channel, event.text);
      break;
    case 'assistant-text':
      addAssistantText(event.text, lane, 'text', { uuid: event.uuid || null, leg: state.activeSessionId });
      break;
    case 'assistant-thinking':
      addAssistantText(event.text, lane, 'thinking');
      break;
    case 'tool-use':
      addToolUse(event.toolId, event.name, event.input, lane);
      break;
    case 'tool-result':
      addToolResult(event.toolId, event.text, event.isError, lane);
      break;
    case 'permission-request':
      addPermissionRequest(event);
      if (!document.hasFocus() && !state.replayingBuffer) notify('Claude needs your OK', `${currentTitle()}: ${event.toolName}`);
      break;
    case 'turn-end':
      for (const key of state.lanes.keys()) sealStream(key);
      // A stop already said "Stopped."; the SDK's matching error result adds nothing.
      if (event.text && !state.stopping) addNotice(event.text, event.isError ? 'error' : 'info');
      state.stopping = false;
      // The SDK reports the chat's running total; the footer shows this turn's share.
      if (typeof event.costUsd === 'number') {
        const turnCost = Math.max(0, event.costUsd - state.lastCost);
        state.lastCost = event.costUsd;
        state.totalCost = event.costUsd;
        addTurnFooter({ ...event, costUsd: turnCost });
        if (!event.spent) recordSpend(turnCost, event.usage);
        renderSpend();
      } else {
        addTurnFooter(event);
      }
      finishTurnGroup(MAIN_LANE, event.durationMs);
      if (!document.hasFocus() && !state.replayingBuffer && !state.queuedCount) notify('Reply finished', currentTitle());
      if (state.queuedCount > 0) {
        // The next queued message is now its own turn; stay busy for it.
        state.queuedCount -= 1;
        dom.messages.querySelector('.bubble-user.queued')?.classList.remove('queued');
        startTurnGroup(MAIN_LANE);
        break;
      }
      setBusy(false);
      refreshSessions();
      refreshContextUsage();
      break;
    case 'notice':
      addNotice(event.text, event.level || 'info');
      break;
    case 'error':
      addNotice(event.text, 'error');
      setBusy(false);
      break;
    case 'closed':
      setBusy(false);
      state.conversationId = null;
      // The CLI process ended (an error, a crash, a sleep). The next message
      // must resume this chat, not start a blank one that has lost the thread.
      if (state.activeSessionId) state.pendingResume = state.activeSessionId;
      renderStatusLine();
      break;
    case 'stderr':
      console.warn('[cli]', event.text);
      break;
    default:
      break;
  }
}

bridge.onConversationEvent(routeConversationEvent);

bridge.onMenuCommand((command) => {
  if (command === 'review-stale') promptStale({ manual: true });
  if (command === 'show-archived') toggleArchived();
  if (command === 'new-chat') newChat({ keepFolder: true });
  else if (command === 'pick-folder') pickFolder();
  else if (command === 'interrupt') stop();
  else if (command === 'toggle-sidebar') toggleSidebar();
  else if (command === 'toggle-panel') togglePanel();
  else if (command === 'toggle-theme') toggleTheme();
  else if (command === 'follow-system-theme') followSystemTheme();
  else if (command === 'mode-recent') setSidebarMode('recent');
  else if (command === 'mode-project') setSidebarMode('project');
  else if (command === 'mode-group') setSidebarMode('group');
  else if (command === 'providers') openProviders(state.profileId);
  else if (command === 'compress-archived') compressSessions(state.sessions.filter(isArchived));
  else if (command === 'worktrees') openWorktrees();
  else if (command === 'collapse-sidebar') collapseSidebar();
  else if (command === 'expand-groups') expandGroups();
  else if (command === 'collapse-steps') setTranscriptOpen(false);
  else if (command === 'expand-steps') setTranscriptOpen(true);
});

async function pickFolder() {
  const result = await bridge.pickFolder({ defaultPath: state.cwd });
  if (!result.ok) return;
  await setCwd(result.path);
  await bridge.setPrefs({ lastCwd: result.path });
  if (state.conversationId) {
    await newChat({ keepFolder: true, notice: `Folder changed to ${tilde(result.path)}. New chat started.` });
  }
}

async function stop() {
  if (!state.conversationId) return;
  state.stopping = true;
  await bridge.interrupt({ conversationId: state.conversationId });
  setBusy(false);
  addNotice('Stopped.');
}

function toggleSidebar() {
  const hidden = dom.app.classList.toggle('sidebar-hidden');
  layoutPanes();
  bridge.setPrefs({ sidebarHidden: hidden });
}

function togglePanel() {
  const hidden = dom.app.classList.toggle('panel-hidden');
  layoutPanes();
  bridge.setPrefs({ panelHidden: hidden });
}

function resizeInput() {
  dom.input.style.height = 'auto';
  dom.input.style.height = Math.min(dom.input.scrollHeight, 220) + 'px';
}

dom.input.addEventListener('input', () => {
  resizeInput();
  saveDraft(dom.input.value);
});
dom.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    send();
  }
});
dom.permissionMode.addEventListener('change', renderStatusLine);
dom.sendBtn.addEventListener('click', send);
dom.stopBtn.addEventListener('click', stop);
dom.newChat.addEventListener('click', () => newChat({ keepFolder: true }));
dom.refresh.addEventListener('click', refreshSessions);

// History changes outside this window: a terminal session, Claude Desktop, or a
// second window of this app. The main process watches the files; focus is the
// belt-and-braces catch in case an event was missed while the app was away.
bridge.onSessionsChanged(() => refreshSessions());
bridge.onSpend(({ usd }) => {
  recordSpend(usd);
  renderSpend();
});
window.addEventListener('focus', () => refreshSessions());
dom.cwdBtn.addEventListener('click', pickFolder);
dom.themeBtn.addEventListener('click', toggleTheme);
dom.panelBtn.addEventListener('click', togglePanel);
dom.ctxRefresh.addEventListener('click', () => refreshContextUsage('full'));
dom.mcpRefresh.addEventListener('click', refreshConnectors);
dom.compactBtn.addEventListener('click', compactChat);
dom.modelSelect.addEventListener('change', (e) => chooseModel({ model: e.target.value }));
dom.effortSelect.addEventListener('change', (e) => chooseModel({ effort: e.target.value }));
dom.modelSelect.addEventListener('focus', loadModels);
dom.keepAwake.addEventListener('click', async () => {
  const result = await bridge.keepAwake({ on: !state.keepAwake });
  state.keepAwake = Boolean(result.on);
  dom.keepAwake.classList.toggle('on', state.keepAwake);
  dom.keepAwake.setAttribute('aria-checked', String(state.keepAwake));
  bridge.setPrefs({ keepAwake: state.keepAwake });
});
dom.attachBtn.addEventListener('click', async () => {
  const result = await bridge.pickFiles();
  if (result.ok) addAttachments(result.paths);
});
dom.sessionSearch.addEventListener('input', (e) => {
  state.filter = e.target.value;
  if (state.textSearch && state.textSearch.term !== state.filter.trim()) state.textSearch = null;
  renderSessions();
});
// Enter searches inside the chats themselves, not just their titles.
dom.sessionSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && state.filter.trim().length >= 2) {
    e.preventDefault();
    searchInsideChats(state.filter.trim());
  }
  if (e.key === 'Escape') {
    dom.sessionSearch.value = '';
    state.filter = '';
    state.textSearch = null;
    renderSessions();
  }
});
/** The one path that changes sidebar grouping, from the control or the menu. */
function setSidebarMode(mode) {
  if (!mode || mode === state.sidebarMode) return;
  state.sidebarMode = mode;
  bridge.setPrefs({ sidebarMode: mode });
  renderSessions();
}

dom.sidebarModes.addEventListener('click', (e) => {
  setSidebarMode(e.target.closest('button')?.dataset.mode);
});

dom.newGroup.addEventListener('click', () => createGroup());
dom.collapseAll.addEventListener('click', collapseSidebar);
el('tidy-link').addEventListener('click', openTidyUp);
el('fold-btn').addEventListener('click', (e) => setTranscriptOpen(e.altKey));

// The menu is a floating element, so anything that moves or defocuses it closes it.
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
window.addEventListener('resize', layoutPanes);
dom.sessionList.addEventListener('scroll', closeMenu);
document.addEventListener('mousedown', (e) => {
  if (!dom.menu.hidden && !dom.menu.contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !dom.menu.hidden) closeMenu();
});
dom.permissionMode.addEventListener('change', async (e) => {
  state.permissionMode = e.target.value;
  if (state.conversationId) {
    await bridge.setPermissionMode({ conversationId: state.conversationId, mode: state.permissionMode });
  }
});

// Drag and drop onto the window attaches files.
let dragDepth = 0;
/** Only an OS file drag opens the attach overlay; dragging a chat must not. */
const draggingFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  if (++dragDepth === 1) dom.dropOverlay.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (draggingFiles(e)) e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  if (--dragDepth <= 0) {
    dragDepth = 0;
    dom.dropOverlay.hidden = true;
  }
});
window.addEventListener('drop', (e) => {
  dragDepth = 0;
  dom.dropOverlay.hidden = true;
  if (!draggingFiles(e)) return;
  e.preventDefault();
  const paths = [...(e.dataTransfer?.files || [])].map((f) => f.path).filter(Boolean);
  if (paths.length) addAttachments(paths);
});

document.addEventListener('click', (e) => {
  const anchor = e.target.closest?.('a[href^="http"]');
  if (!anchor) return;
  e.preventDefault();
  window.open(anchor.href, '_blank');
});

/* ------------------------------ bootstrap ------------------------------ */

(async function init() {
  const boot = await bridge.bootstrap();
  state.profiles = boot.profiles;
  state.home = boot.home;
  state.sidebarMode = SIDEBAR_MODES.has(boot.sidebarMode) ? boot.sidebarMode : 'recent';
  state.collapsedProjects = new Set(boot.collapsedProjects || []);
  state.collapsedParents = new Set(boot.collapsedParents || []);
  state.groups = normalizeGroups(boot.groups || []);
  state.collapsedGroups = new Set(boot.collapsedGroups || []);
  state.openRows = new Set(boot.openRows || []);
  state.showArchived = Boolean(boot.showArchived);
  state.archived = new Set(boot.archived || []);
  state.pinned = new Set(boot.pinned || []);
  state.forks = boot.forks || {};
  state.mcpOff = boot.mcpOff || {};
  state.spend = boot.spend || {};
  state.chosenModel = boot.model || null;
  state.effort = boot.effort || null;
  state.desktopArchiveSeen = new Set(boot.desktopArchiveSeen || []);
  state.desktopGroupsSeen = new Set(boot.desktopGroupsSeen || []);
  state.archiveDecisions = boot.archiveDecisions || {};
  setPaneWidth('sidebar', boot.sidebarWidth || PANE_LIMITS.sidebar.base, { save: false });
  setPaneWidth('panel', boot.panelWidth || PANE_LIMITS.panel.base, { save: false });
  wireResizer(dom.sidebarResizer, 'sidebar');
  wireResizer(dom.panelResizer, 'panel');
  applyTheme(boot.theme || 'system');
  if (boot.sidebarHidden) dom.app.classList.add('sidebar-hidden');
  if (boot.panelHidden) dom.app.classList.add('panel-hidden');
  layoutPanes();
  if (boot.keepAwake) {
    const result = await bridge.keepAwake({ on: true });
    state.keepAwake = Boolean(result.on);
    dom.keepAwake.classList.toggle('on', state.keepAwake);
    dom.keepAwake.setAttribute('aria-checked', String(state.keepAwake));
  }

  const preferred =
    state.profiles.find((p) => p.id === boot.lastProfile && p.ok) ||
    state.profiles.find((p) => p.ok) ||
    state.profiles[0];
  state.profileId = preferred?.id || null;
  renderProfileSwitch();
  renderModelPicker();

  await setCwd(boot.lastCwd || boot.home);

  const blocked = state.profiles.filter((p) => !p.ok);
  if (blocked.length && blocked.some((p) => p.id === state.profileId)) {
    showBanner(blocked[0].reason, blocked[0].remedy);
  }

  renderOutputs();
  renderBackgroundTasks();
  renderConnectors();
  renderContextUsage();
  renderStatusLine();
  renderSpend();
  refreshCompressed();
  await refreshSessions();
  dom.input.focus();
  // Offer to tidy idle chats once the list is on screen, never before. What
  // Claude Desktop already archived is offered first, so the two prompts do
  // not arrive together and the idle list does not re-offer the same chats.
  setTimeout(async () => {
    // No pop-ups at launch: idle chats and Desktop archives wait behind the
    // sidebar's Tidy up link until you choose to look.
    await importDesktopGroups();
    renderTidyLink();
  }, 900);
})();
