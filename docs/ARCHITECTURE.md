# Architecture

How the app is built, how a chat flows through it, where it keeps data,
and why it is built this way. For how to work on it, see
[DEVELOPMENT.md](DEVELOPMENT.md). For what the interface does, see the
[README](../README.md).

## The shape in one picture

```
┌─────────────────────────── Electron main (Node) ───────────────────────────┐
│ main.js        window, app lifecycle, the conversations map                │
│ ipc/*.js       IPC handlers, one file per area (prefs.js: settings)        │
│ runner.js      one Conversation per open chat ──spawns──▶ Claude Code CLI  │
│ profiles.js    providers → env + secrets                   (Agent SDK)     │
│ sessions.js    history listing and replay  ◀──reads── <config>/projects/   │
│ procs.js       every CLI process and its children                          │
│ subagents.js   small one-shot helper queries (titles, review, search)      │
└──────────────┬──────────────────────────────────────────────────────────────┘
               │ IPC through preload.js (contextBridge: window.api)
┌──────────────▼──────────────── Renderer (sandboxed) ───────────────────────┐
│ plain scripts, no bundler: core → transcript → dialogs → sidebar →         │
│ providers → panel → chat → boot                                            │
└─────────────────────────────────────────────────────────────────────────────┘
```

The app does not talk to a model itself. Each chat is a real Claude Code
process, started through `@anthropic-ai/claude-agent-sdk`. So the tools,
MCP servers, plugins, skills, `CLAUDE.md` and session history are the
same ones the terminal CLI uses, and a chat started here can be resumed
in the terminal, and the other way round.

## Processes

| Process | Runs | Count |
|---|---|---|
| Electron main | `src/main/*.js`, CommonJS | 1 |
| Renderer | `src/renderer/*`, sandboxed, no Node | 1 window |
| Claude Code CLI | the SDK's native binary, one per open chat | 0…n |
| CLI children | MCP servers, Bash commands, hooks the CLI starts | any |
| Helper sub-agents | one-shot SDK queries from `subagents.js` | at most 1 at a time |

## Main process modules

Every module opens with a comment that says what it is for and why. Read
that first. This table is the map.

### Chats and the CLI

| Module | Role |
|---|---|
| `main.js` | Window and app lifecycle, quit handling. Holds the `conversations` map and hands it, with `send` and the window, to each `ipc/` area. |
| `ipc/common.js` | `handle(channel, fn)`: the payload is always an object and any throw comes back as `{ ok: false, error, remedy? }` (`fail`). `onConv` also finds the running chat or answers "That chat is no longer running." |
| `ipc/app.js` | `app:bootstrap`, `prefs:set`, `shortcuts:recording`, badge, focus, keep awake. |
| `ipc/conv.js` | `conv:*`: start a chat, send, permission, sub-chat and held-message answers, mode, model, connectors, compact, rewind. |
| `ipc/sessions.js` | `sessions:*`, `spend:*`, `subagent:*`, `desktop:groups`: history, search, spend, titles and reviews. |
| `ipc/providers.js` | `providers:*`: list, save, delete, import an env file, sign in. |
| `ipc/config.js` | `config:*`: the Connectors and plugins sheet, for a provider's folder or `~` (~/.claude). After a change, every running chat it reaches is updated through its query. |
| `config-cli.js` | Runs the bundled binary's `mcp` and `plugin` subcommands for the two modules below, never editing files itself: spawn with an argument array, no shell, timeouts, strict name checks, `ConfigError`. Secrets go on stdin and are scrubbed from any error text. |
| `mcp-servers.js` | Lists MCP servers by scope from `.claude.json` and `.mcp.json` (read only), checks their health (`mcp list`), adds and removes them. Only env and header keys, and URLs without their query, go back. |
| `plugins.js` | Installs, enables, disables and uninstalls plugins and adds and removes marketplaces; lists them from `plugin list --json`. |
| `chat-refresh.js` | `refreshChat`: `setMcpServers`, `toggleMcpServer` or `reloadPlugins` on each running chat a change `reaches`. |
| `ipc/claude-settings.js` | `claude-settings:choices`: the pick lists for the Claude Code settings sheet, with no chat running: the standard model aliases plus the provider's own tier model ids, and the output styles (the built-in `default`, `Explanatory`, `Learning`, and the names of `output-styles/*.md` in the target's config folder; names only). |
| `ipc/permissions.js` | `permissions:*`: the Permissions sheet, for a provider's folder or `~`, and the open folder. Lists rules from the user and local files, the project and managed tiers (`resolveSettings`, in the `withConfigDir` queue), what a provider loads from ~/.claude, and the open chat's own (`listPermissionRules`: descriptions, session rules). After a change, running CLIs re-read the file themselves; chats of providers that load ~/.claude's settings live get it through `applyFlagSettings`. Also `claude-settings:*`: the Claude Code settings sheet's values from the user file and its Effective settings list (`resolveSettings` effective and provenance, masked in main), and one allowlisted key set in the user file. |
| `permissions.js` | Checks rules (`Tool` or `Tool(specifier)`) and modes (the SDK's `PermissionMode`), and changes only `permissions.allow`/`ask`/`deny` and `defaultMode` in the user `settings.json` and the folder's `.claude/settings.local.json`, plus the keys in `SETTING_KEYS` (thinking, summaries, output style, attribution, co-authored-by, auto memory, auto compact, fast mode, fallback models, cleanup days, language, effort, model; each value checked) in the user file only: every other key kept in order, written through a temp file and a rename with the file's mode (through a link to its target), one backup in the app data folder's `settings-backups/` before the first change of a run, refused when the file changed since the sheet read it (mtime and hash) or does not parse. |
| `ipc/housekeeping.js` | Compressed archive, worktrees, folder and file pickers, `shell:reveal`, `env:info`. |
| `menu.js` | The application menu, with keys from the shortcut prefs, and the right-click text menu. Taken down while the shortcuts sheet records. |
| `prefs.js` | `prefs.json`, held in memory; a file that will not parse is moved aside. `costPrefs` gives the cost settings with their defaults. |
| `preload.js` | The only bridge. Exposes `window.api`: one function per IPC channel, plus subscriptions for `conv:event`, `sessions:changed`, `spend` and menu commands. |
| `runner.js` | `Conversation`: one long-lived streaming `query()` per chat. Turns SDK messages into UI events, asks permission, wraps the SDK's control calls. |
| `chat-options.js` | How a chat's query is set up: environment limits, the tool list, system-prompt text, the SDK options and the hooks below. |
| `chat-cards.js` | The permission and MCP elicitation cards of one chat: asks, waits for the answer on `conv:permission` or `conv:elicitation`, and settles or cancels them on a stop or close. |
| `chat-input.js` | The streaming input queue (`InputQueue`) and each message's content, attachments included. |
| `sdk-shapes.js` | Pure readers for control-call replies (account, plan usage, connectors, sign-in), MCP elicitations and their answers, and an ExitPlanMode plan: only what the renderer may show. |
| `messages.js` | `translate(message, ctx)`: one SDK message as UI events plus the Conversation state it changes, with a handler per type and per `system` subtype. Pure. Its block readers (`assistantBlockEvents`, `userBlockEvents`, `peerMessageOf`) are also what `session-replay.js` replays transcripts with, so a replayed chat shows what the live one did. |
| `sdk.js` | Loads the ESM-only Agent SDK once (`loadSdk`), and `serial()`, the one-at-a-time queue history calls and helper sub-agents each use. |
| `sub-chats.js` | The in-process MCP tool `propose_sub_chat` and its prompt line. The call waits until the person picks Start or Keep here on the card, then tells Claude which. |
| `cli-binary.js` | Finds the CLI binary in `app.asar.unpacked`. Left to itself, the SDK picks the copy inside the archive, which cannot run. |
| `procs.js` | Starts each CLI as a tracked process (its own process group on macOS/Linux) and stops it with all its children. Records pids in `children.json`, each with the app process that owns it, so the next launch can clean up after a crash without touching the live chats of another running copy of the app (the installed one and `npm start` share that file). |
| `platform.js` | Everything that differs per OS: data folders (`dataDir()`, the one every module uses: `CCD_DATA_DIR`, else Electron's userData), folder size, process lookup and stopping (`taskkill` on Windows), the sign-in terminal, Git Bash. Each function takes the platform as an option, so tests run every branch. |
| `json-file.js` | `readJson` with a fallback, and `writeJson` through a temp file and a rename, for every JSON file the app keeps. |

### Providers

| Module | Role |
|---|---|
| `profiles-store.js` | Providers (subscription, API key, Bedrock, Vertex, gateway) as data in `providers.json`, and their secrets (safeStorage or a named Keychain item): list, save, delete, discover config folders, import an env file. Secrets never reach the renderer. |
| `profiles.js` | `resolveProfile`: builds a chat's CLI environment from a stored provider (its own variables, decrypted secrets) and brings in your setup through `setup-sync.js`. |
| `provider-routing.js` | Strips inherited `ANTHROPIC_*` and other routing variables from every chat's environment. `routingIn` refuses to start a chat whose settings would reroute it: endpoint, token or backend variables (or `apiKeyHelper`) in the repo's `.claude/settings.json` or `settings.local.json` for any provider, and in the provider's own `settings.json` for one that sends a secret (subscription, API key, gateway). A repo that sets a proxy or extra CA certificates only warns. |
| `setup-sync.js` | Brings the chosen parts of `~/.claude` into a provider's own config folder. **Live** (`auto`): at each chat start the settings snapshot (routing env scrubbed), the MCP servers from `~/.claude.json` and the enabled plugins go to the SDK's `settings`, `mcpServers` and `plugins` options in memory; `CLAUDE.md` is one import line, `@~/.claude/CLAUDE.md`, written (via a temp file and rename) only where the provider has none of its own, and never through a link to yours. The MCP servers include the chat folder's local-scope ones from `~/.claude.json`. Carried settings are flag settings, so `chat-options.js` drops those the project's or local `.claude/settings*.json` already set (`outputStyle`, `statusLine`, `attribution`, `includeCoAuthoredBy`, `disableAllHooks`, and single `env` variables); merged ones such as `permissions` and `hooks` are kept whole. **Snapshot** (`manual`): copied on add, Sync now or the menu, and a chat loads only the `shared-*.json` files the last recorded sync wrote (these are deleted when their part is turned off or the provider goes live). The Providers screen shows which parts of `~/.claude` changed since the last sync (`changedSinceSync`: content compared in main, labels only sent). |
| | In both modes skills, agents, commands and output styles are copied, as a mirror: `.ccd-sync.json` in the provider's folder lists what the app copied, so entries you deleted from `~/.claude` go too, and a folder whose source has not changed is skipped. Plugins are never copied: each enabled plugin's `installPath` from `~/.claude/plugins/installed_plugins.json` is passed as a local plugin, read only. Older providers move on: `shareConnectors` on becomes live with every part, off becomes a snapshot with every part, loaded after the first sync. |
| `folder-mirror.js` | Mirrors a folder's top-level entries for `setup-sync.js`: removes only what it copied before, and skips the copy when the source's names, sizes and times are unchanged. Links are copied as their targets. |

### History

| Module | Role |
|---|---|
| `sessions.js` | Lists and reads transcripts through the SDK. Calls are serialized because the SDK reads `CLAUDE_CONFIG_DIR` from the environment (`withProfile`). Also: fork, rename, delete, sub-agent transcripts. |
| `session-replay.js` | `normalize`: stored transcript entries as the turns the live chat shows, tags on the user side unwrapped. Pure. |
| `session-files.js` | A chat's leg files, read from disk and merged into one history, which survives compaction. |
| `user-images.js` | Image blocks on a user message as thumbnail parts (type and base64 checked), and the 20 MB budget of image data per replayed transcript. Pure. |
| `session-search.js` | Text scans of transcripts: a chat's opening for the title sub-agent, keyword search, finding a message's uuid. |
| `spend-records.js` | Spend from Claude Code's `cost-state` records in transcripts: per day for the spend panel (`spendHistory`), one chat's spend (`savedCostState`), and the saved total a resumed run subtracts (`savedCostTotal`). One scanner finds the records for all three. |
| `transcript-io.js` | Finding and reading transcript files: an index of a config folder's transcripts, line-by-line reading, message blocks and tool-result text. |
| `chats.js` | Joins the transcripts that belong to one chat (each compaction or resume starts a new one) using Claude Desktop's session stores. Read-only. The read is kept until `watch.js` sees a store change. |
| `notes.js` | Titles and summaries the title sub-agent wrote (`ai-notes.json`), and the background titling of recent untitled chats. |
| `chat-names.js` | One name per chat: the automatic name after a chat's first reply, and the sidebar Rename of a running chat. See [Chat names](#chat-names). |
| `links.js` | Which sessions a session started (linked sessions), from tool results and the CLI's live-session registry. |
| `desktop-groups.js` | Groups made in Claude Desktop, read from its config. Read-only. |
| `watch.js` | Watches transcript and store folders, debounced, and tells the renderer when history changed elsewhere. Ignores writes from chats this window is running. A store change drops the cached `chats.js` read at once. |
| `archive.js` | Compresses a finished chat's transcripts to `.gz` and restores them. Deletes an original only after the copy reads back with the same hash. |
| `worktrees.js` | Finds leftover git worktrees and removes the ones that cannot lose work; a worktree with changes or unpushed commits goes only when the user ticks it (`force`), and a running or locked one never. |

### Token and cost control

| Module | Role |
|---|---|
| `reply-cap.js` | The token budget for one MCP reply, from how much room the chat has left. |
| `compress.js` | Shrinks a large reply by its type (JSON, log, search results, line table) instead of cutting it at a character count. |
| `tool-store.js` | Keeps the full copy of any reply that lost content, in the cache folder. Claude can read it back without a permission card. |
| `subagent-tier.js` | Maps the *Subagent model* setting (same as chat, or a fixed Haiku/Sonnet/Opus) to a model name for sub-agents that name none. |
| `subagents.js` | Helper queries with no MCP, no `CLAUDE.md`, few or no tools, a cheap model and no saved session: chat titles, diff review, search ranking, new-topic check. |
| `review.js` | File excerpts for a diff review, and a cache so the same diff is never reviewed twice. |
| `review-pipeline.js` | `/multireview`: the working diff with untracked new files (`collectDiff`), split into batches of whole files (`chunkDiff`), three read-only passes per batch run together through `subagents.reviewPass`, their findings grouped by agreement with no model call (`groupFindings`), and a price estimate for the confirm card. Opt-in only; a finished review is cached by diff in `reviews.json`. |
| `task-notes.js` | Parses a background sub-agent's completion note into a card. |

## Renderer

Plain scripts loaded in order by `index.html`. There is no bundler and no
framework. Each file adds functions to the shared page scope, and only
`boot.js`, loaded last, runs code at load.

| File | Role |
|---|---|
| `markdown.js`, `groups.js`, `steps.js`, `paths.js`, `diff.js`, `spend.js`, `format.js`, `shortcuts.js`, `commands.js`, `views.js` | Pure logic, no DOM. `views.js` decides what an event does to a background chat's status (`chat-background.js` `bufferEvent` applies it). `shortcuts.js` is also `require`d by `menu.js`, which builds the menu's labels and accelerators from it (`menuLabel`). `format.js` `money` is the one money formatter (two decimals, thousands separators). Loaded as `window.X` in the page and `require`d directly by the tests. |
| `icons.js` | The shared SVG icon set: `icon(name, { size, label })` returns an inline stroked `<svg>`, `iconHtml(name)` the same as a string. Unknown names throw. Loaded before `core.js`; the path table is plain data, so the tests `require` it. |
| `core.js` | The single `state` object, DOM handles, shared utilities, transcript lanes. Chat keys: `currentProfileId`, `sessionKey` (`profile:session`, the key a chat is filed under everywhere), `chatKey` (the open chat's) and `parseKey`. |
| `transcript.js` | Messages, streaming, the card shell (`makeCard`), step groups and the turn outline. The `transcript-*.js` files after it hold the rest of the transcript: |
| `transcript-turns.js` | Turn groups folding into the "Worked" row, the turn footer, fold/unfold all, rendering stored turns. |
| `transcript-branch.js` | Queued messages; Edit, Rewind and Branch from here. |
| `transcript-tools.js` | Tool use and result cards, the diff view, reviews. |
| `transcript-agents.js` | Sub-agent lanes (subsessions, orphan cards) and sub-agent rows. A subagent the main chat starts is its Agent call's card among the steps, in launch order: a status pill, Stop in the card's actions slot (`makeCard({ actions: true })`), findings first when opened, its transcript behind its own toggle. Folded group heads and the "Worked" head carry a tally (`Steps.agentTally`). A report that lands after its row's group closed adds to one "N agents finished · show" line at the end of the chat, decided by event order only so live, parked-chat replay and saved history match; a report with no row (after compaction) gets a findings card. Also the not-final marker. |
| `transcript-cards.js` | Question, plan and permission cards, notices and known-error banners, nudges, compaction cards. |
| `transcript-connectors.js` | Connector requests (elicitation) and held peer messages. |
| `dialogs.js` | Prompt and confirm dialogs (Electron has no `window.prompt`), floating menus, and `openSheet`, the titled sheet every full-window dialog is built on (it focuses the first control, and keeps looking while the caller fills the sheet, until the person acts in it). |
| `sidebar.js` | The chat list: Recent, folder and Groups views, Pinned, search inside chats, collapse and Archived toggles. |
| `sidebar-rows.js` | What every view draws with: chat rows and their branches, Show more, the `⋯` button, drop targets. |
| `sidebar-groups.js` | Groups (create, rename, move, delete, file a chat), the Claude Desktop group import, the Groups view. |
| `sidebar-menus.js` | Chat, folder and group menus and the actions only they start (summarize, rename, delete, Make a shareable page). |
| `sidebar-tidy.js` | Archive, the stale-chat rules, the Tidy up sheet, `markDone`. |
| `sidebar-resize.js` | Pane widths and the resizers between panes. |
| `providers.js` | The Providers sheet and list, provider switch, working folder. |
| `providers-form.js` | The provider editor: name, type, folder, setup sync, connection and model fields, Import, Delete, Save. |
| `panel.js` | Info panel: model and effort, context use and the compact nudge, background tasks, output files, status line, theme. |
| `panel-connectors.js` | Connector rows (status, Sign in, switch), per-chat switches, Refresh and reconnect, the Connectors sheet (`/mcp`). |
| `panel-connector-popover.js` | One connector's details popover: Reconnect and Sign in. |
| `panel-spend.js` | Spend records and breakdowns, week bars, account and plan usage, rate limits, the status bar's usage segment. |
| `claude-settings.js` | The Claude Code settings sheet (Settings… beside the mode picker, or Claude Code settings in the app menu and the shortcuts list; no `/` command yet, as `chat-send.js` runs those). Model and Output style are selects of known values with Not set and Custom…; a saved value that is not listed stays as its own option: the allowlisted settings as form controls for a provider's user settings.json, and the Effective settings list with each key's source and an Open file button (`shell:reveal`). Values arrive masked: env values and anything key, token, header or helper-like never reach the renderer. |
| `permissions.js` | The Permissions sheet (menu, `/permissions`, or Rules… beside the mode picker): Allow, Ask and Deny, each rule a plain description with its syntax as a hint, and a scope badge, Remove and Add rule for user and folder-local rules, the default permission mode. |
| `manage.js` | The Connectors and plugins sheet (menu, or Add or remove connectors… under the connectors): the sheet, provider picker and tabs. |
| `manage-servers.js` | Its Connectors tab: list, health check, remove, add a connector. |
| `manage-plugins.js` | Its Plugins tab: install, switch and uninstall plugins, add and remove marketplaces. |
| `slash.js` | The `/` popup above the composer (commands per provider, matched and grouped App, Built-in, Skills by `commands.js`; `__*` and removed entries hidden), and output of local slash commands. Commands that open a terminal screen (`/mcp`, `/model`, `/login`…) are answered with the app's own UI in `chat-send.js` `send()`. |
| `chat.js` | Starting and opening chats, the banner and busy state, sub-chats. |
| `chat-send.js` | `send()`, the slash commands the app answers itself, the cold-cache and new-topic offer cards, drafts, attachments. |
| `chat-background.js` | Parked and kept idle chats, `bufferEvent` and `routeConversationEvent`, the "In the background" rows, badge, notifications. |
| `chat-archive.js` | Compressing and restoring chats, the Clean up worktrees sheet. |
| `keymap.js` | The Keyboard shortcuts sheet, and the hints (`data-shortcut`, `data-shortcut-title`) that show the keys in effect. While it records, main takes the menu down so a press is recorded, not run. |
| `styles.css`, `styles-*.css` | The stylesheet in seven files, linked in cascade order (the order matters): tokens, themes, base and sidebar; chat and shared controls; panel; dialogs; the desktop-look layer that restyles the earlier files (`styles-polish.css`); feature areas; sheets. |
| `boot-cli-output.js`, `boot-commands.js`, `boot-wiring.js` | Loaded just before `boot.js`, definitions only: keyed notices and the Claude Code output card; the menu command table and pane toggles; the `wire*` listener groups and select settings. |
| `boot.js` | Conversation events (`CONVERSATION_EVENTS`, one handler per kind, checked against the main process by `test/event-kinds.test.js`) and the code that runs at load: bridge hookups, the `wire*` calls, start-up (`init`). |

Logic that can be tested without a DOM goes into one of the pure files.
That is the rule that keeps the renderer testable without a browser.

## A chat turn, end to end

1. **Send.** Before sending, `chat-send.js` may stop with a card: in a large
   chat whose prompt cache has expired it offers to compact first, and when
   the message looks like a new task it offers a new chat (a cheap
   `subagents.js` check). Then `send()` calls `api.startConversation` when
   the chat has no running process yet (`conv:start`), passing the
   provider, folder, session to resume, model, effort and connectors to
   switch off.
2. **Start.** `ipc/conv.js` builds a `Conversation` with the cost settings
   from prefs (`costPrefs` in `prefs.js`). `start()` resolves the provider into an environment, sets the
   compaction window and output caps, and opens `query()` with an
   `InputQueue` as its prompt. The CLI is spawned through
   `procs.spawnTracked`. Connectors the chat had off are switched off
   before the first message is handed over.
3. **Message.** `conv:send` pushes the user message into the queue. The
   queue stays open between turns, so one CLI process serves the whole chat.
4. **Stream.** `runner.js` reads the SDK stream and emits normalized events
   (`delta`, `assistant-text`, `tool-use`, `tool-result`, `turn-end`, …),
   each tagged with `conversationId` and a `lane` (the main thread, or the
   tool call of a sub-agent). `ipc/conv.js` forwards them on `conv:event`.
5. **Route.** `chat-background.js` `routeConversationEvent` sends an event to the
   chat on screen, or buffers it in that chat's background view, which
   replays it when you switch back.
   Leaving an idle chat parks it too, as a view with status `idle` and an
   expiry timer (`keepIdle` pref, `parkCurrentChat`/`armIdleExpiry`), so
   other sessions can still reach its CLI. Idle views are not listed, not
   badged, and at most 5 are kept. A `turn-start` or `peer-message` makes
   one `working`; its `turn-end` ends it like any parked chat: `done`,
   listed as Finished, badged and notified, closed after the same time.
6. **Permission.** When a tool needs approval, the SDK calls `canUseTool`.
   `chat-cards.js` (`askPermission`) emits `permission-request` and waits. Your choice comes back
   on `conv:permission`. *Allow always* applies the CLI's own suggested
   rule, or a session rule for that tool when there is none.
7. **Hooks** (`chatHooks` in `chat-options.js`) run inside the CLI's loop:
   - `PostToolUse` on `mcp__*`: compress a large reply (`reply-cap.js`,
     `compress.js`, `tool-store.js`).
   - `SubagentStart`: add a short brief asking for a compact report.
   - No hook changes a tool's input: auto mode refuses a call whose input
     a hook changed after its review. *Subagents run: Wait for results*
     is a line in the system prompt instead (`systemAppend`), asking for
     `run_in_background: false` on Agent calls.
8. **Turn end.** The renderer adds the turn's cost footer and updates
   the sidebar row, spend and context use. A message you queued during the
   turn starts the next one. With automatic review on, changed files are
   reviewed through `subagents.js`.
9. **Close.** `conv:dispose`, closing the window, or quitting ends the
   queue and stops the process tree through `procs.js`. Quitting with
   chats still working asks first.

### Event kinds

`started`, `init`, `turn-start`, `delta`, `assistant-text`,
`assistant-thinking`, `tool-use`, `tool-result`, `task-started`,
`task-result`, `background-tasks`, `permission-request`,
`permission-settled`, `sub-chat-proposal`, `sub-chat-settled`,
`mcp-elicitation` (an MCP server asks for input through the SDK's
`onElicitation`: `mode` `url` is a sign-in card whose http(s)-only `url` opens
in the browser, then Done reconnects the server; `form` draws its primitive
`fields`; answered on `conv:elicitation` with accept, decline or cancel; a
background chat shows it as needs-you), `mcp-elicitation-settled` (withdrawn by
the CLI, or cancelled by a stop or close), `command-state`, `command-output`, `commands`, `human`, `peer-message` (a
message another session sent this chat, shown as a "From …" card; it starts
a turn, preceded by `turn-start` when the chat was idle), `peer-hold` (a
peer message Claude Code holds because the two sessions' permission modes
differ, or a setting says so: a card with Deliver and Deny, answered on
`conv:peer-hold`; sent again for the same `holdId` when the hold changes),
`peer-hold-settled` (that hold delivered, denied, expired or dropped, with its
`outcome`), `notice` (a line in the transcript at a `level`; one with a
`key`, such as `api-retry` for each retry of a failed API call, replaces its
own text instead of stacking), `stderr` (what the CLI printed: kept in the
console, and shown as a collapsed "Claude Code output" card when a line looks
like an error or the turn fails), `error`, `turn-end` (its `text` for a failed
turn comes from `resultErrorText`), `closed`, `compact` (a compaction's progress card,
`handleCompactEvent` in `transcript-cards.js`), `rate-limit` (a subscription's
usage window, in the status bar through `handleRateLimit` in `panel-spend.js`).

They are produced in `messages.js` (`translate`, applied by `runner.js`) and handled in `boot.js`
(`handleConversationEvent`). Add a new kind in both places. Failure codes
(a refused start's `startup_failure_reason`, an assistant message's `error`,
an `api_retry`) become plain text with a fix in `failures.js`, which has an
entry for every code in the SDK's typings (checked by `test/failures.test.js`).

## Where data lives

### Written by this app

App data folder: `~/Library/Application Support/Claude Code` on macOS,
`%APPDATA%\Claude Code` on Windows.

| File | Holds |
|---|---|
| `prefs.json` | Window size, sidebar mode, groups, pins, archive set, theme, per-chat model and connectors, cost settings |
| `providers.json` | Providers. Secrets are encrypted with `safeStorage` (Keychain on macOS, DPAPI on Windows) or named Keychain items |
| `ai-notes.json` | Titles and summaries written by the title sub-agent, and who named each chat (`autoTitle`, `userNamed`) |
| `spend-index.json` | Parsed cost records, so spend is not re-read from every transcript |
| `reviews.json` | Diff review cache |
| `children.json` | Pids of running CLI processes, for crash cleanup |
| `compressed.json` | Index of archived (gzipped) chats |
| `settings-backups/` | A settings file as it was before the first change of an app run from the Permissions or Claude Code settings sheet: `<sha1 of its path, 12 chars>-<name>.bak`, mode 0600, with `index.json` mapping each hash to the file's path |
| renderer `localStorage` | Unsent drafts |

Cache folder: `~/Library/Caches/ClaudeCodeDesktop` (macOS),
`%LOCALAPPDATA%\ClaudeCodeDesktop` (Windows). It holds full copies of
compressed tool replies, mode 0600, swept after 7 days or past a size cap.
The path has no spaces on purpose, so Claude can read it back with shell
commands the CLI accepts as read-only.

### Owned by Claude Code

Each provider's config folder (`~/.claude` or its own `CLAUDE_CONFIG_DIR`)
holds the transcripts under `projects/` and the live-session registry under
`sessions/`. The app reads these directly for speed. It writes to them only
through the SDK (rename, delete, fork), and in one place itself: archiving
replaces a transcript with its `.gz` copy, and restoring puts it back.
`setup-sync.js` also writes into a provider's own folder, never into
`~/.claude`: `CLAUDE.md` (only its own import line or copy), the copied
skills, agents, commands and output styles, the `shared-*.json` snapshots and
`.ccd-sync.json`, the list of what it copied.
The Permissions sheet (`permissions.js`) edits the `permissions` key, and
the Claude Code settings sheet edits the keys in `SETTING_KEYS` (user file
only), and nothing else, of the provider's `settings.json` (or `~/.claude/settings.json`)
and of a folder's `.claude/settings.local.json`, keeping a copy of each from
before its first change of a run in the app data folder (`settings-backups/`),
never next to the file. It never writes a project or managed settings file.

### Owned by Claude Desktop

The `claude-code-sessions` stores and `claude_desktop_config.json` are read
only, to join chat legs and bring over Desktop groups. The app never writes
to them.

## Chat names

A chat has one name, shown in the sidebar and used by Claude Code (the
`name` in its live-session record, which other sessions see in ListAgents
and address with SendMessage). `Conversation.rename` sets both with one SDK
control call, `query.renameSession(title, sessionId, source)`, which writes
the transcript's custom title and renames the live session. `source` is
`'host'` for a name the person gave (Claude Code's nameSource `user`) and
`'model'` for an automatic one (nameSource `hook`).

- **When:** at a chat's first reply that ends well in this run (`chat-names.js`,
  from the `turn-end` event). A title the background titler already wrote is
  reused; otherwise the title helper writes one. Old chats are named at their
  first reply after opening, not on open, so looking at a chat never moves it
  up in Recent. The `autoTitles` pref (Automatic chat names, in the info
  panel's Cost controls) turns it off.
- **The person's name wins:** a name is never replaced automatically when
  Claude Code's nameSource is `user`, the note says `userNamed`, or the
  custom title differs from the app's own `autoTitle`.
- **Sidebar Rename** on a running chat goes through the same call with
  `'host'`; on a closed chat it falls back to the SDK's transcript-only
  `renameSession(sessionId, title)`. So does auto-naming when the query has
  no `renameSession` (an SDK without it).

## Design decisions

Each of these is a choice that looks odd until you know why.

| Decision | Why |
|---|---|
| A real Claude Code process per chat, not direct API calls | You get the full tool suite, MCP, plugins, skills and shared history for free, and they behave exactly as in the terminal. |
| One long-lived `query()` with an open input queue | Many turns on one process, and `canUseTool` works only in streaming mode. That is how permission cards reach the UI. |
| History calls serialized behind `withProfile` | The SDK reads `CLAUDE_CONFIG_DIR` from the process environment. Two calls at once would read the wrong provider's history. |
| Providers are data, not code | Any number of them, of any kind, with no code change per provider. Inherited `ANTHROPIC_*` variables are stripped so the shell cannot reroute a chat. |
| Secrets decrypted only in main, passed straight to the child env | The renderer shows model output and opens links. It never holds a token. |
| Renderer sandboxed, strict CSP, http(s)-only links, no in-window navigation | Model output is untrusted. `markdown.js` escapes everything before it adds tags. |
| Plain scripts, no bundler | Nothing to build to run from source. Pure logic lives in DOM-free files that Node tests load directly. |
| Each CLI in its own process group, recorded on disk | Closing stdin ends the CLI, but not an MCP server that ignores the hang-up, nor anything after a crash. Stopping the group, and sweeping at the next launch, leaves nothing running. |
| Compress MCP replies by type, keep the full copy | Cutting at a character count drops the end, often the error or the paging cursor. One oversized reply can force a compaction and a loop of repeated calls. |
| Helper sub-agents stripped down, one at a time | Titles, reviews and search should cost cents. They must never fan out into many processes or touch files the chat is editing. |
| Compact at 200k tokens by default | Every turn re-sends the whole history. A 1M window that fills up costs far more per turn than an earlier compaction. |
| Sub-chats are an in-process tool that waits for the card | The tool result is how Claude learns the choice, so it never does the work twice. No permission card: the sub-chat card is the question. The new chat is linked to its parent through the same `forks` pref as a fork. |
| Read Claude Desktop's stores, never write them | Joining chat legs needs them, but another app owns that data. |
| The app edits the `permissions` key of user and folder-local settings.json, and an allowlist of other keys in the user file, itself | The SDK can read rules but has no call to change them on demand. Writes are atomic, keep a backup, and refuse if the file changed. |
| Platform differences in one module, platform passed as an option | One place to look for OS-specific code, and every branch is testable on a Mac. |

## Packaging

`electron-builder` makes a macOS `.app` (`npm run dist`) and a Windows
NSIS installer and zip (`npm run dist:win`).

- The CLI binary (~400 MB) is `asarUnpack`ed, since a file inside an archive
  cannot be executed. `cli-binary.js` points the SDK at that copy.
- Each platform ships only its own binary, using per-platform `files`
  exclusions in `package.json`.
- npm installs only the host's binary, so `tools/fetch-cli.js` fetches
  another platform's binary with `npm pack` before a cross-build.
- The app is unsigned. Signing needs an organization certificate.
