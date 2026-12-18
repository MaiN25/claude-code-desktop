# Claude Code Desktop

A Claude Desktop-style GUI that runs **Claude Code** underneath, so you get the
desktop chat surface plus the things the official desktop app lacks: the real
tool suite, your MCP servers, plugins and skills, `CLAUDE.md`, working
directories, and resumable sessions shared with the CLI.

It runs chats through any number of **providers** — a Claude subscription, an
Anthropic API key, Amazon Bedrock, Google Vertex AI, or any Anthropic-compatible
gateway — set up in **Providers…** (⌘,) and switched from the title bar.

## Running it

```sh
cd ~/code/claude-code-desktop
npm start
```

To build a double-clickable `.app`:

```sh
npm run dist     # output in dist/
```

### Windows

```sh
npm run dist:win   # dist/Claude Code-Setup-<version>.exe and a portable .zip
```

This works from a Mac too: `tools/fetch-cli.js` first downloads the Windows
Claude Code binary, which npm only installs on Windows itself. The installer is
unsigned, so SmartScreen warns on first run until it is signed.

On Windows:

1. Install [Git for Windows](https://git-scm.com/download/win). Claude Code runs
   its shell tool through Git Bash, and the app shows a banner if it is missing.
2. Shortcuts use Ctrl where macOS uses ⌘ (Ctrl+N, Ctrl+., Ctrl+Shift+L).
   Change them under **File → Keyboard Shortcuts…** (Ctrl+/). The menu bar
   hides itself; press Alt to show it.
3. Tokens are encrypted for your Windows account (DPAPI). Reading a named
   Keychain item is macOS only.
4. Signing in to a subscription provider opens a Command Prompt running the
   bundled `claude.exe auth login`.
5. Data is kept in `%APPDATA%\Claude Code`, compressed tool output in
   `%LOCALAPPDATA%\ClaudeCodeDesktop`.
6. Chats waiting for you show as a dot on the taskbar icon (its tooltip says
   how many), where macOS shows a Dock badge.

## Testing

```sh
npm test                  # unit tests, no network
npm run smoke             # live end-to-end check, under a cent on Haiku
npm run smoke -- --review # adds a diff review and its cache, about 2 cents
npm run check:tokens      # live check of the token savings, about 5 cents
```

`npm run check:tokens` drives real chats through the app's runner against a
local test connector with synthetic data. It checks the compact window,
connectors switched off before the first turn, the subagent model and brief,
the Bash output limit, and that a large connector reply is compressed, still
parses, and has a full copy Claude can search without a permission card.

`npm run smoke` launches the app with a throwaway data folder, runs a few tiny
real chats in a temporary folder (a streamed reply, a file edit behind a
permission card, a fork, a background chat) and checks that closing every chat
leaves no Claude Code process behind. It deletes every session it created.
Run it after any change to the renderer.

The renderer is plain scripts loaded in order by `index.html`, no bundler:
`core.js` (state, DOM, utilities), `transcript.js`, `dialogs.js`,
`sidebar.js`, `providers.js`, `panel.js`, `chat.js`, and `boot.js`, which is
last because it is the only one that runs code at load.

## How it works

```
Electron main                          Claude Code
┌───────────────────────────┐          ┌──────────────────────┐
│ profiles.js  env + token  │─────────▶│ claude (Agent SDK)   │
│ runner.js    one query    │◀─stream──│  tools, MCP, skills  │
│ sessions.js  history      │          └──────────────────────┘
└───────────┬───────────────┘
            │ IPC (contextBridge)
┌───────────▼───────────────┐
│ renderer  chat, tool cards │
└───────────────────────────┘
```

Each chat is a real Claude Code process started through the Agent SDK, so
tools, MCP servers, plugins, skills and history are the CLI's own.

* [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): every module, a chat turn
  end to end, where data is kept, and the design decisions behind them.
* [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): the change workflow, tests,
  builds, coding practices, and recipes for common changes.

## What the interface gives you

| | |
|---|---|
| **Sessions** | Every CLI chat from both backends, newest first, searchable. Click one to read its history and keep going — same session id, so the CLI sees your additions too. |
| **Permissions** | Each tool call appears as a card with *Allow once*, *Allow always*, *Deny*. "Allow always" applies the SDK's own permission suggestions, so it stops asking for that pattern. The dropdown also offers auto-accept-edits, plan mode, and bypass. |
| **Folder** | Per-chat working directory, so `CLAUDE.md`, project settings and relative paths resolve the way they do in the terminal. |
| **Attachments** | Drag files onto the window or use `+`. Images go inline as content blocks; anything else is handed over as a path for Claude's own file tools, which keeps large files out of the prompt. |
| **Tool calls** | Collapsed cards showing the call and its output, expanding on click. Errors expand themselves. |
| **Keyboard shortcuts** | Every command can have keys of your choosing: **Keyboard Shortcuts…** (`⌘/`) in the app menu on a Mac, the File menu on Windows. See [Keys](#keys). |

### Groups and subgroups you make yourself

The sidebar's third mode, **Groups**, holds groups you create and fill, nested as
deeply as you like. Make a top-level one with the `+` next to the mode switch, a
nested one from a group's `⋯` menu via *New subgroup…*, or either from a
chat's own `⋯` menu. File a chat by dragging it onto any group or subgroup;
*Remove from …* takes it out again, and so does dropping it on **Ungrouped**.
Drag a group header onto another group to re-nest it, or use *Move group to*,
which lists every group by full path (`Payouts / Reviews`). Headers collapse, and
groups, nesting and collapse state all persist.

A group's count is its whole subtree, so a parent shows the chats filed into its
children too. A chat belongs to at most one group, so filing it moves it rather
than copying it. Anything unfiled appears under **Ungrouped**, where grouped
chats are pruned out of the nested branches as well — no chat is ever drawn
twice.

Two rules keep the tree sound. Nothing can be filed into its own descendant: the
*Move group to* menu omits the group and everything beneath it, and a drag that
would close a loop is refused. And deleting a group never deletes a chat or
silently deletes a subgroup — its chats are ungrouped and its subgroups move up
to take its place, which the confirmation states before you agree.

The tree logic lives in `src/renderer/groups.js`, kept free of the DOM so it can
be tested directly: `test/groups.test.js` covers the path walk, the subtree
rollup, the exclusion rule, and what `normalizeGroups` does with a prefs file
that has a dangling parent, a duplicate id, a session claimed twice, or an actual
cycle — that last one would otherwise hang the recursive render, so every walk
is also depth-capped.

The `⋯` menu on a chat additionally renames and deletes the chat itself.

Dragging a chat is deliberately distinguished from dragging a file in from the
Finder: the window's attach overlay now opens only when the drag actually carries
`Files`, so moving a chat no longer throws up the “drop to attach” sheet.
Naming and confirming use an in-app modal because Electron has no
`window.prompt`.

### Grouping, linked sessions and subagents

The sidebar also groups chats for you, two ways. **Recent** is by date (Today /
Yesterday / Previous 7 days / month). **Project** collapses git worktrees into their parent
repo — `<repo>/.claude/worktrees/<name>` is filed under `<repo>` — so a repo with
eleven worktrees reads as one collapsible group instead of eleven loose chats.
Collapsed groups persist.

#### Linked sessions (the nesting in the sidebar)

A chat can start other chats. Those children are full sessions with their own
transcripts, and Claude Code stores no parent pointer on them, so by default they
sit scattered through the history with no sign of where they came from. The app
reconstructs the hierarchy and nests each child under its parent, with a caret to
collapse the branch, a count of children on the parent, and a dot on any child
still running.

The link is recovered from two places, in `src/main/links.js`:

1. **The parent's transcript.** Each spawn is recorded as an
   `mcp__ccd_session__start_session` tool result reading
   `Started session "<title>" (session_id: local_<uuid>)`. That `local_` id is a
   *host* id, not the real session id.
2. **The pid registry**, `<config>/sessions/*.json`, which maps each host id to
   the real `sessionId`, plus its cwd, status and last update. Where a host id is
   no longer in the registry, the title is matched instead and the newest
   candidate wins.

Self-parenting is skipped, cycles are broken, and a child is only nested where it
agrees that session is its parent — so no chat is ever rendered twice. The scan
streams each transcript with a cheap substring reject before any JSON parsing and
caches per file on mtime and size; a cold pass over 262 sessions takes about two
seconds, so the sidebar paints flat immediately and re-nests when the scan lands.
While a search filter is active the list goes flat, so a match is never hidden
inside a collapsed branch.

One detail worth knowing before changing the parser: in the stored JSONL the
result's quotes are escaped (`Started session \"…`), so the pre-filter matches on
`Started session` without a quote. Requiring the quote matches nothing at all,
which is silent — it yields zero parents rather than an error. `test/links.test.js`
guards this.

#### Sub-chats (Claude suggests a separate chat)

When part of the work is a deliverable of its own (a branch or PR, a document, a
long investigation), Claude can suggest moving it into a sub-chat instead of a
subagent. A card shows the proposed title and brief, both editable, with
**Start sub-chat** and **Keep here**. Start opens a new chat in the same folder
with the brief as its first message, titled and nested under the chat that
suggested it; that chat keeps going in the background and its card gets an
**Open sub-chat** button. A sub-chat can be watched, answered and steered, and
its work stays out of the parent's context. Subagents remain for quick lookups
whose answer the current chat needs next.

#### Subagents (inside a single chat)

Separately, a chat's `Task`/`Agent` subagents are not stored in the main
transcript either: each lives in its own record, linked back only by the
`parent_tool_use_id` of the tool call that started it. The app indexes them (one
cheap head fetch per agent), marks each spawning tool card with a **subsession**
badge, and fetches that subagent's transcript when the card is opened.

Some subagents cannot be placed: a workflow or skill spawns them from a tool call
that is not itself a retrievable transcript, so their parent id resolves to
nothing. Rather than hide them, they are listed under *"Subsessions not yet
linked to a parent call"*. If one is later placed under its real parent, the flat
card is retired so it never appears twice.

Live sessions route the same way: every streamed frame carries the
`parent_tool_use_id` of its lane, so subagent text and tool calls render inside
their own card instead of being mixed into the main reply.

### Browsing groups and projects

Groups mode is a tree you expand in place: your groups first, then every project
folder. A row opens under itself rather
than replacing the list, so you keep your bearings — drilling in and clicking
back was the thing people found confusing. Subgroups expand to any depth, each
level indented against a hairline, and a folder name that appears twice is
disambiguated by its parent (`server · GF4`). Dragging a chat or a group onto a
row still files it.

A row's children are built the first time it opens, not up front: with two dozen
projects, rendering every chat row to show a closed list is wasted work. Which
rows are open is remembered in prefs under `openRows`, keyed `g:<id>`,
`p:<root>` and `archived`. It records what is *open* rather than what is
collapsed, so a fresh profile starts with everything closed instead of
everything expanded.

Nesting is always scoped to what you are looking at. A chat whose parent lives in
another project is shown in its own right rather than vanishing, and a parent's
children from elsewhere are not pulled into a project's list — so the number on a
row matches the number of chats under it.

### Keeping up with history written elsewhere

The sidebar used to refresh at five moments only: launch, the Refresh button,
after deleting a chat, and around the app's own turns. Anything run outside the
window — `claude` in a terminal, Claude Desktop, a second window of this app —
stayed invisible until a manual reload.

`src/main/watch.js` watches each profile's `projects/` directory and every
`Claude*/claude-code-sessions` store, recursively, and tells the renderer to
re-list. A single turn writes to its transcript many times a second, so events
are debounced (1.2s, trailing edge) rather than acted on individually; a full
re-list is about 110ms warm, so reacting is cheap. A directory that cannot be
watched is logged and skipped instead of taking the app down, and the watcher is
closed on `before-quit`. Window focus triggers a re-list too, as a catch for
anything missed while the app was in the background.

Two things the auto-refresh forced:

* **Refreshes no longer overlap.** A burst could otherwise run several passes at
  once and let a slower one overwrite a newer result, so a request arriving
  mid-pass is queued and runs once at the end.
* **Scroll position is held across a render.** The list rebuilds its contents
  from scratch, which used to be harmless because only the user triggered it.
  Now that disk activity triggers it, reading an old chat would otherwise throw
  you back to the top whenever anything wrote a transcript.

### Renaming a chat, and finding the menu

Every chat carries a `⋯` menu with **Rename chat…**, *Archive chat*, *New
group…* and *Delete chat*. Renaming sets the title the CLI itself stores, so it
survives a reload rather than living only in this app. The dialog opens
prefilled with the current title.

That button appears on hover, which makes it easy to miss, so a **right-click
anywhere on a chat row** opens the same menu — as it does on a group head and on
a row in the browse tree.

### What comes across from Claude Desktop

The Desktop store is read for three things this app would otherwise get wrong:

- **The folder**, when a transcript records no `cwd`.
- **A title you typed there.** `titleSource: "user"` marks a name you chose
  rather than one the CLI summarised, and it outranks anything derived here. 26
  chats on this machine carry one, and they were being read and discarded.
- **Its archive flag.** 40 chats are archived in Desktop but not here, so chats
  put away there kept coming back. These are *offered*, once, through the same
  checklist the idle-chat prompt uses — hiding 40 chats without asking is not a
  decision to make for someone. Every chat offered is remembered either way, so
  a No stays No and unarchiving one here is not undone on the next refresh.

- **The groups you made there.** Not from the session store, which has no group
  field at all, but from `claude_desktop_config.json`:

  ```
  preferences.epitaxyPrefs['dframe-group-scopes']['<account>/<workspace>'] = {
    groups:      [{ id: 'cg-…', name: 'GF3 Security Fixes', mode: 'code' }],
    assignments: { 'code:local_<uuid>': 'cg-…' },
    order:       { 'cg-…': ['code:local_<uuid>', …] },
  }
  ```

  The keys are store *record* names, not CLI session ids, so each record is
  opened for its `cliSessionId`; and because a member may be an older leg of a
  chat that has since compacted, every id is followed to the head of its chain.
  `order` gives the arrangement that was made, `assignments` decides
  membership, so a chat reassigned elsewhere is not counted twice.

  Import is additive and happens once per group: a chat already in a group here
  is left alone, a group deleted here is not recreated, and because the listing
  is capped a group already imported is topped up when a missing member shows
  up later. Two groups and 49 chats came across on this machine.

### A chat shows in one place at a time

In the Groups view the folder rows below your groups list only chats that are
not filed in one. They used to list everything, so each grouped chat appeared
twice — once under its group and once under its folder: 49 of 203 visible chats
in this history. A chat *linked beneath* a grouped chat counts as filed too,
or it shows nested under the group and again as a root under its folder.

### Folder rows are not groups

In Groups mode the folder rows come from each chat's `cwd`, so they are derived,
not something you made, and a subgroup has nothing to hang off. Their `⋯` menu
therefore offers **New group from this folder**, which makes a real group with
that name holding those chats; from then on it renames, takes subgroups and
accepts drags like any other group. The menu also offers a plain *New group…*
and, when groups exist, moving the whole folder's chats into one.

### Archiving idle chats

**Show Archived Chats** in the View menu is a checkbox, off by default, and it
controls whether the row exists at all — archived chats are ones you have put
away, so a permanent row for them is clutter in a list of live work. Turning it
on switches to Groups, opens the row and scrolls it to the top of the list:
Archived sits last, so otherwise its contents open below the fold and the menu
item looks like it did nothing. The tick and the row are kept in step through
prefs, so the menu never claims the opposite of what the sidebar shows.

On launch, any chat with no activity for four days or more is offered for
archiving. One prompt per chat would mean dozens of dialogs on a real history, so
they arrive as a single checklist with a running count and a select-all. Choosing
*Archive selected* hides the ticked ones; *Cancel* means not now and goes quiet
for another four days; *Never ask for these* takes the ticked ones out of the
rotation for good. Nothing is deleted — archived chats live under
**Groups › Archived**, and any chat's `⋯` menu toggles its archived state. *View ›
Tidy up idle chats…* runs the same pass on demand.

### Resizable panes

Drag the seam either side of the transcript to resize the sidebar and the info
panel; double-click a seam to reset it, or focus it and use the arrow keys
(Shift for larger steps). Widths are clamped to sensible bounds and persist.

**The chat keeps a floor of 440px.** A width was only ever checked against its
own bounds, never against the window, so a sidebar dragged to 520 and a panel
to 440 left the chat a 210px ribbon in an 1180px window — every message a
narrow column, the folder chip spilling under the panel, and a provider
banner 243px tall on its own. When the window cannot spare what the panes ask
for they give way, the panel first; the width you dragged stays saved and comes
back when the window grows. Measured on the same chat, that alone took the
transcript from 265,659px of scroll to 124,496px, because the text stopped
wrapping into a ribbon.

### One row per chat, not per transcript

The SDK lists *transcripts*, and one conversation owns several: each compaction
or resume starts a new CLI session id and a new JSONL. A chat that compacted four
times showed up four times under the same title. `src/main/chats.js` reads every
`Claude*/claude-code-sessions` store — there is more than one — builds the
`priorCliSessionIds` chains and collapses each chain to one row, which carries a
`4×` badge so the other legs are accounted for rather than silently dropped. On
this machine that is 264 transcripts shown as 212 chats.

**Which leg the row shows.** The live one — the leg the Desktop store names as
current. Legs are *sequential with partial replay*, not nested supersets: each
one replays part of the leg before it and then carries on, so only the live leg
holds the newest messages. Size is no guide. In one chain here an older leg was
1.6% larger than the live one and ended two days earlier, so picking the fullest
leg by `fileSize` showed a stale conversation — that rule was tried and
reverted. The store records the current leg, so the row trusts that and falls
back to the newest leg by modification time when the named one is missing.

A compaction leg's first prompt is the boilerplate *"This session is being
continued…"*, which makes a useless title, so the row borrows a title from a leg
that starts with something the user actually typed.

**Reading a leg's history.** The SDK's `getSessionMessages` builds the
conversation by walking `parentUuid` links, which breaks on a chat that was
compacted: the compaction starts a fresh branch with no parent, leaving two
disjoint chains in one file. The walk then returns only the newest branch — four
messages for a 1532-message transcript, so the chat opened on nothing but
compaction boilerplate. The transcript is therefore also read straight off disk
in file order, skipping sidechain and subagent frames, and whichever source
yields more messages wins. Chats that were never compacted are unaffected, and
the cost is nothing measurable: the three biggest transcripts, at 20–23MB, parse
in 58–94ms.

Replay also drops what the CLI writes into the user side of a transcript as
plumbing — a slash command's captured output, the caveat printed before one,
background-task notices — so a compacted chat ends on the last real exchange
instead of `<local-command-stdout>Compacted </local-command-stdout>`. Injected
`<system-reminder>` blocks are stripped from a message rather than discarding
the message, which used to lose any question that happened to carry one.

The same stores fix the folder. A transcript often records no `cwd`, which sent
149 of 212 chats into a `(no folder)` bucket that mixed every project together;
the store knows the folder, so the row falls back to it and that bucket is now
empty. Sessions that merely share an opening prompt — repeated smoke tests, say —
are *not* collapsed: they are genuinely separate chats.

### Reading a long chat

A replayed chat is a lot of material — one here is 293 turns — so the parts that
are bulk rather than conversation collapse to a single line, and a click opens
them:

| Collapsed as | What it holds |
| --- | --- |
| *Pasted text* | A `<pasted_content>` block. The closing tag repeats the id (`</pasted_content id="aed1">`), and of 114 pastes in this history not one closes with a bare tag, so a strict match leaked the whole block into the bubble as raw markup. |
| *From another session* | A `<cross-session-message>` from a peer agent. A message that arrives while the chat is open shows the same card live, titled with the sender's name, and starts a turn; chats can send these too (`SendMessage`, `ListAgents`). When the sender's permission mode differs from this chat's, Claude Code holds the message instead: an *A message from … is waiting* card shows it with Deliver and Deny, and Claude sees nothing until you deliver it. |
| *Output* | What a `!` command printed. The command itself stays on one line above it. |
| *Earlier conversation, compacted* | The summary a compaction writes. One of these rendered 7727px tall — 19% of the whole transcript. |
| *From another agent* | An `<agent-message>` hand-back, with the task ids and token counts dropped and the agent's words kept. |
| *Thinking*, tool calls | As before, one line each with their status. |

**Machinery never reaches a bubble.** The CLI wraps its own business in the
user turn, and anything unrecognised used to render as raw tags — a
`<side-sessions-event>` block appeared in the transcript word for word as
something the person had supposedly said. The envelopes are named rather than
matched by shape, because the same scan that found them (11,564 user text
blocks) also found `<div>` 103 times, `<span>` 195, `<td>` 70 and `<MudText>`
15 — markup people pasted or asked about, which a catch-all would have eaten.
Of 8,145 user messages now rendered, none leaks a tag.

A pasted image arrives as the CLI's own marker holding an absolute path into a
temp directory — `[Image: source: /private/tmp/claude-504/-Users-…/images/6.webp]`.
Only the file name is kept: *[Image: 6.webp]*.

**Tool calls fold into runs.** A run of steps between two things Claude said
collapses to one line that says what happened — *Read phase-03.md, ran 2
commands, called 5 tools* — and opens into a row per step, each still its own
expandable card. One chat here held 59 Bash calls and 59 thinking blocks; as a
card each they buried the conversation, so folding them took it from 293
rendered turns to 147 and from 43,527px of scroll to 27,506px.

Rows read as verbs rather than wire names: `Ran`, `Read`, `Edited`, and for an
MCP tool the server drops away so `mcp__slack-mcp__reply_in_thread` becomes
*Reply in thread*. The exact tool name stays on the input label inside the row,
which is what you want when something looks wrong. A failed step shows red and
opens itself.

A run of one step is left as that step. Folding it swapped what the card says
— *Ran `cd /tmp/fixflags && node --test …`* — for the bucket phrase *Ran a
command*, so the fold cost detail rather than saving room; 63 of the 253 groups
in this chat were runs of one.

Replayed history arrives folded. A live run stays open so it can be watched and
folds itself once Claude starts talking again. Thinking counts as a step but is
never named in the summary, since it is not an action — unless it is all the run
contained, which reads *Thought it through*.

What you said hugs the right edge and takes only the width it needs. Full
width with a border it read as one more tool card: in a replayed chat, *Yes,
push + PR* was indistinguishable from the step group under it, so there was no
telling who had said what.

A plain message longer than 1200 characters is clamped to about ten lines with a
*Show more* toggle, so a wall of text does not have to be scrolled past. Across
this history that collapsing and filtering took the liveops chat from 39,889px
of scroll to 31,066px with nothing lost.

**Opening a chat lands on the newest message.** The transcript sets
`scroll-behavior: smooth` for your own scrolling, and under that a
programmatic scroll animates — each new call restarting the animation. Following
a replay of 667 turns it crawled and stopped 245,222px short of the end, which
is why a long chat looked like it had no recent messages in it. Our own scrolls
are issued as `instant`, so smooth stays where it belongs.

Markdown tables render as tables. Without that they arrive as a paragraph of
pipes — `| Open check | Answerable? ||---|---||` — and this history is full of
comparison tables. Alignment is set with a class rather than a `style`
attribute, because the renderer's `style-src 'self'` policy blocks inline
styles. A link this app cannot follow, such as an in-transcript
`#local_<uuid>` session reference, shows its own label instead of raw
`[…](…)` syntax.

### Appearance

The theme button is a two-state toggle on what you can currently see: one click
always flips light to dark and back. It used to cycle `system → dark → light`,
which meant one of every three clicks changed nothing — whenever "system" already
resolved to the theme on screen, going from light to dark took two clicks.
*View › Follow System Appearance* restores system tracking, and while it is on the
window follows the OS live. The icon is a crescent for dark, a rayed sun for
light, and a half-filled disc while following the system.

### Multi-pass review (`/multireview`)

Type `/multireview` to review the folder's uncommitted changes, new files git
does not track yet included (or this branch against `main` when the tree is
clean). It never runs by itself: it shows the price first (about 3 to 30 cents
for a normal diff) and waits for Run review. A long diff is split into
batches of whole files (up to 40,000 characters each, at most 5 batches),
reviewed one after another; files past the fifth batch are listed as not
reviewed. In each batch three read-only helpers look at the same files apart
from each other and from the chat: *Correctness* and *Deletion first* on
Sonnet, *Fresh eyes* on Haiku. The card shows each pass as it runs. Findings
come back as one list, grouped by how many passes raised the same problem
(same file, nearby lines, same topic). Passes that disagree are both shown;
none is picked. The same diff reviewed again is free; `/multireview fresh`
runs it anew. The name is not `/review` so Claude Code's own `/review` stays
available.

### Starting a session in the installed app

The SDK resolves its own native CLI binary relative to `sdk.mjs`, and in the
packaged app that path runs through `app.asar`. The SDK's existence check
passes — Electron's `fs` shim reads archive members quite happily — but no
path through an archive can be executed, so sending the first message died
with `spawn ENOTDIR` and no hint as to which path was at fault. Nothing could
start a session in the installed app at all; `npm start` was unaffected,
because there is no archive in a dev run, which is why every read-only part
(history, transcripts, groups) looked healthy.

The binary is 393MB, so electron-builder already leaves an executable copy in
`app.asar.unpacked`. `src/main/cli-binary.js` resolves the binary the way the
SDK does — from the SDK's own location, since the package is nested in the
SDK's `node_modules` rather than hoisted — maps `app.asar` to
`app.asar.unpacked`, refuses to hand back any path still inside the archive,
and the runner passes the result as `pathToClaudeCodeExecutable`. Verified in
the packaged bundle: the child process now starts and waits for input.

### Install location

`npm run install:app` builds the bundle and installs **Claude Code.app** into
`/Applications`, where macOS expects it — the repo stays a source checkout. The
app's name comes from the top-level `productName` in `package.json`; with it only
under the `build` key, a dev run identifies itself as Electron instead.

The install step deletes `dist/` once the copy lands. Left in place, Spotlight
indexes `dist/mac-arm64/Claude Code.app` as a second launchable app, so ⌘-space
offers two "Claude Code" entries — one of them a stale build that will never be
updated again.

The icon is the Claude mark on a black plate, generated by `tools/make-icon.js`
from the installed Claude.app artwork: it separates mark from plate by colour,
keeps the largest connected blob so the plate's speckle texture is discarded, and
repaints the plate black while leaving the source alpha alone. It must stay
full-bleed and opaque — macOS 26 shapes transparent artwork onto its own light
tile, which is why a bare glyph on transparency came out as a white square.

### Info panel (⌘I)

All of it is read from the running session, not estimated:

| Section | Source |
|---|---|
| **Environment** | provider, folder (worktrees shown as `repo ⟩ worktree`), git branch, model |
| **Context** | `getContextUsage()` — the same category rows as `/context`, with a proportional bar, per-row share, free space before auto-compact, and a **Compact chat** button |
| **Connectors** | `mcp_servers` at startup, refreshed through `mcpServerStatus()`; chips show connected / failed / pending |
| **Background tasks** | the `background_tasks_changed` stream |
| **Outputs** | files touched by `Write` / `Edit` / `NotebookEdit` this session, each revealable in Finder |
| **Keep computer awake** | Electron `powerSaveBlocker` |

### Status line

A full-width bar along the bottom: state, model, a context meter that turns amber
past 70% and red past 90%, tool count, session cost, folder and branch.

### Theme

`⌘⇧L` or the title-bar button cycles **follow system → dark → light**, and the
choice is remembered. Tokens are defined once per theme and every surface reads
them, so both modes stay consistent.

### Keys

Defaults (Ctrl instead of ⌘ off a Mac):

| | |
|---|---|
| `⌘N` | New chat |
| `⌘O` | Change folder |
| `⌘.` | Stop |
| `⌘K` | Search chats |
| `⌘B` | Toggle sidebar |
| `⌘I` | Toggle info panel |
| `⌘⇧L` | Cycle theme |
| `⌘1` / `⌘2` / `⌘3` | Sidebar grouping: Recent / By Project / Groups |
| `⌘⇧A` | Show archived chats (on/off) |
| `⌘,` | Providers |
| `⌘/` | Keyboard shortcuts |
| `Enter` / `Shift+Enter` | Send / newline |

**Keyboard Shortcuts…** (`⌘/`, in the app menu on a Mac and the File menu
elsewhere) lists every command, including ones with no default
such as Compact chat and Go to message box. Click a shortcut and press new
keys; Esc cancels and ⌫ removes it. Keys another command holds move to the new
one, with a note on both rows. Keys the standard menu keeps (copy, paste,
quit, close, zoom) are refused, and so is a key that would only type. Choices
are saved in the app's prefs and apply to the menu and every hint at once.

The three grouping items are one radio group in **View**, so the menu shows
which one is current. The tick follows the sidebar's own control too: changing
grouping there rebuilds the menu, rather than letting the two drift apart.

## Notes

* Switching provider or folder starts a new chat, because each is a different
  login and config directory.
* A chat you leave idle keeps its Claude Code process for 15 minutes by
  default (Settings: *Keep idle chats reachable*: 15 minutes, 1 hour, until
  quit, or off), so other sessions can still message it. About 250 MB each,
  at most 5 kept; past that the oldest closes. Kept chats are not listed under
  *In the background* until a message starts them working.
* Provider secrets are decrypted in the main process and passed straight into
  the child environment. They are never sent to the renderer or written in
  plain text.
* `settingSources` is set to `user`, `project`, `local`, matching the CLI, so
  your `CLAUDE.md` and settings apply.
