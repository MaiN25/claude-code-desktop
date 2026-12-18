'use strict';
/* Renderer core: shared state, DOM handles, utilities and transcript lanes. */

const bridge = window.api;
const { renderMarkdown, escapeHtml } = window.Markdown;
const Groups = window.Groups;
const { SUB_CHAT_TOOL, isSubagentTool, toolVerb, summarizeSteps, outlineSteps, applyPlanTool, agentTally } = window.Steps;
const Diff = window.Diff;
const Paths = window.Paths;
const { formatTokens, relativeTime, dayGroup, money, dayKey, bytes, formatDuration, plural } = window.Format;

/** Sidebar groupings. A stored mode outside this set falls back to 'recent'. */
const SIDEBAR_MODES = new Set(['recent', 'project', 'group']);

/** Mime type for dragging a chat onto a group; also marks the drag as internal. */
const DRAG_SESSION = 'application/x-ccd-session';

/** Mime type for dragging a group onto another group, which reparents it. */
const DRAG_GROUP = 'application/x-ccd-group';

/** Lane key for the main conversation thread; subsession lanes use a tool_use id. */
const MAIN_LANE = '__main__';

/**
 * What belongs to the chat on screen and starts empty. A new or opened chat
 * gets these back (`resetChatState`), and a parked chat carries them away.
 */
function chatDefaults() {
  return {
    /** Group a just-started chat is filed into once it has a session id ("New chat in this group"). */
    newChatGroupId: null,
    /** The chat's first message ({ text, at }) while it is new here: its sidebar row shows before the file exists. */
    firstSent: null,
    outputs: [],
    bgTasks: [],
    contextUsage: null,
    connectors: [],
    model: null,
    toolCount: null,
    totalCost: 0,
    /** Last cumulative cost reported, so each turn's footer shows its own share. */
    lastCost: 0,
    /** The open chat's charges since it was opened, and its cost before this run. */
    chatSpend: null,
    chatBase: null,
    /** When the open chat last finished a turn, or was last changed on disk. */
    lastActivity: null,
    /** Subagents this chat started: toolId -> { description, status, startedAt, finishedAt }. */
    tasks: new Map(),
    /** Each subagent's row among the steps: toolId -> { card, box (its root), pill, body (its findings), name }. */
    taskCards: new Map(),
    /** Whether the context nudge was already shown for this chat. */
    nudged: false,
    /** For a chat started from a sub-chat card until it has an id: { parentKey, title, card }. */
    subChatParent: null,
  };
}

const state = {
  ...chatDefaults(),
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
  // Keys drawn in the current sidebar render; reset at the start of each pass.
  shownThisPass: new Set(),
  /** Rows the user has opened in Groups mode: `g:<id>`, `p:<folderKey>`, `archived`.
      Tracked as opened rather than collapsed so a fresh profile starts closed. */
  openRows: new Set(),
  /** Whether Archived appears in the list at all. Off unless asked for. */
  showArchived: false,
  /** Session keys the user has archived out of the lists. */
  archived: new Set(),
  // Chats unarchived by sending a message here (key -> time), held until a listing agrees.
  unarchivedLocally: new Map(),
  /** Session keys pinned to the top of the sidebar. */
  pinned: new Set(),
  /** Model and effort picked in the composer; null leaves it to the CLI's settings. */
  chosenModel: null,
  effort: null,
  /** What new chats start with: the last pick. */
  defaultModel: null,
  defaultEffort: null,
  /**
   * Model and effort per chat key, so reopening a chat keeps its own: a chat
   * resumed on another model re-sends its whole history uncached.
   */
  chatModels: {},
  /** Normally-off tools a chat turned on, by chat key: ["Artifact", ...]. */
  chatTools: {},
  /** Auto-compact window in tokens (null: Claude Code's own) and the subagent tier. Set from bootstrap; defaults live in prefs.js. */
  compactAt: null,
  subagentModel: null,
  /** 'turn': review each turn's file changes when it ends; 'off': only on request. */
  autoReview: null,
  /** Offer a new chat when a message in a long chat starts a new task. */
  topicCheck: null,
  /** A push succeeded in this chat since your last message: the next one may start fresh. */
  pushed: false,
  pendingPush: null,
  skipTopicCheck: false,
  /** Offer to compact a big chat whose cache expired, before its next message. */
  coldCompact: false,
  skipColdCheck: false,
  /** Models the backend offers, filled once a chat is attached. */
  models: [],
  /** Branches made here: child session key -> the chat it came from. */
  forks: {},
  /** Shortcut choices that differ from the defaults: { commandId: accelerator | '' }. */
  shortcuts: {},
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
  /** Spend by day: 'YYYY-MM-DD' -> a Spend.addToDay record. */
  spend: {},
  /** Which spend row is expanded. */
  spendOpen: null,
  /** Spend per day from Claude Code's cost records. */
  history: {},
  /** The "Not final" note under an answer given while subagents still run. */
  notFinalMarker: null,
  /** Latest reported state of each message sent while Claude worked, and whether Claude Code reports them. */
  cmdStates: {},
  /** Whether the Subagents list shows finished ones too. */
  showDoneTasks: false,
  sawCommandStates: false,
  /** Messages sent while Claude was working, not yet started as a turn. */
  queuedCount: 0,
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

  keepAwake: false,
  /** The profile `models` was listed for, so a provider switch reloads it. */
  modelsFor: null,
  /** Set by Stop until its turn ends, so the SDK's matching error adds no second notice. */
  stopping: false,
  /** Signature of the last session tree applied, to skip identical re-nests. */
  treeSig: '',
  /** Pane widths in px, set from prefs at start-up and by the resizers. */
  sidebarWidth: null,
  panelWidth: null,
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
  compactAtSelect: el('compact-at-select'),
  subagentSelect: el('subagent-select'),
  autoReviewSelect: el('auto-review-select'),
  topicCheckSelect: el('topic-check-select'),
  coldCompactSelect: el('cold-compact-select'),
  subagentsWaitSelect: el('subagents-wait-select'),
  subagentUseSelect: el('subagent-use-select'),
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

/* ------------------------------ chat keys ------------------------------ */

/** The profile the open chat runs under (or a parked chat's, given its saved state). */
const currentProfileId = (holder = state) => holder.activeProfileId || holder.profileId;

/**
 * `profile:session`, the key a chat is filed under everywhere: groups, pins,
 * prefs, the sidebar maps. Takes a `{ profileId, sessionId }` or the two ids.
 */
const sessionKey = (chat, sessionId) =>
  typeof chat === 'object' && chat ? `${chat.profileId}:${chat.sessionId}` : `${chat}:${sessionId}`;

/** The open chat's key, or `new` before it has a session id. */
const chatKey = (holder = state) => (holder.activeSessionId ? sessionKey(currentProfileId(holder), holder.activeSessionId) : 'new');

/** `{ profileId, sessionId }` back out of a key. */
function parseKey(key) {
  const cut = key.lastIndexOf(':');
  return { profileId: key.slice(0, cut), sessionId: key.slice(cut + 1) };
}

/* ----------------------------- utilities ----------------------------- */

const tilde = (p) => Paths.tildeOf(p, state.home);
const { baseName, worktreeNameOf } = window.Paths;

/** Last two path segments — enough to recognise a folder without the full path. */
const shortPath = (p) => (p ? Paths.shortPathOf(tilde(p)) : '—');

const IS_MAC = Paths.isMac(navigator.platform || navigator.userAgent);
const keyLabel = (text) => Paths.keyLabel(text, IS_MAC);

/** The keys a command has now, as they read on this platform; '' when it has none. */
const shortcutLabel = (id) => Shortcuts.display(Shortcuts.effective(state.shortcuts, IS_MAC)[id], IS_MAC);
/** " with ⌘." for a sentence about stopping, or nothing when Stop has no keys. */
const stopKeys = () => (shortcutLabel('interrupt') ? ` with ${shortcutLabel('interrupt')}` : '');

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
    case SUB_CHAT_TOOL:
      return input.title || '';
    default:
      return pick('command', 'query', 'pattern', 'url', 'path', 'file_path', 'description', 'jql', 'statement') || '';
  }
}

/** Disclosure chevron; CSS rotates it rather than swapping the glyph. */
const CARET_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor"' +
  ' stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9 5.5 15.5 12 9 18.5"/></svg>';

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
  closeImageLightbox();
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
