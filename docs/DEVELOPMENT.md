# Development

How to work on the app: the change workflow, testing, building, and the
practices the code follows. For how it is built, see
[ARCHITECTURE.md](ARCHITECTURE.md).

## Setup

```sh
cd ~/code/claude-code-desktop
npm install
npm start          # run from source
```

`npm install` fetches the Claude Code binary for this machine only.

To run from source without touching your real prefs, providers and drafts,
give it a throwaway data folder:

```sh
CCD_USER_DATA="$(mktemp -d)" npm start
```

| Variable | Effect |
|---|---|
| `CCD_USER_DATA` | The app's data folder (prefs, providers, process registry). Used by `npm run smoke`. |
| `CCD_DATA_DIR` | Data folder for main modules run outside Electron (tests, `tools/`), and the tool-output cache. |

DevTools: **View → Toggle Developer Tools**.

## The change workflow

1. **Edit** the code. Keep pure logic in modules that tests can load (see
   [Practices](#practices)).
2. **`npm test`**: unit tests, no network, a few seconds. Always.
3. **`npm run smoke`**: after any renderer change, or any change to how
   chats start, stream, fork or stop. It costs under a cent.
4. **`npm run check:tokens`**: after any change to compaction, connectors,
   sub-agents, output caps or reply compression. It costs about 5 cents.
5. **`npm run install:app`**: only once all edits are saved. See the warning
   below.
6. **Commit** (see [Commits](#commits)).

> **Do not build while files are changing.** `electron-builder` reads file
> sizes and contents at different moments. A file that changes while it
> packs shifts every file after it inside `app.asar`, and the installed app
> fails at launch with a `SyntaxError` in an unrelated file. If that
> happens, run `npm run install:app` again once editing has stopped.

## Tests

### Unit tests (`npm test`)

`node --test test/`, using `node:test` and `node:assert/strict`. No network,
no Electron, no real Claude Code.

What is covered:

- Every pure main module: compression, reply cap, archive, chats, links,
  sessions parsing, worktrees, procs, platform, profiles, review, sub-agent
  model setting, task notes, spend records.
- The DOM-free renderer modules: `markdown.js`, `groups.js`, `steps.js`,
  `paths.js`, `diff.js`, `spend.js`.

How the code is made testable:

- **Renderer logic** goes into a DOM-free file wrapped in a small UMD
  header. The page sees it as `window.Name`, and a test `require`s it.
- **OS and process calls are injected.** Functions in `platform.js` take
  `{ platform, env, home, run }` options, so a test runs the Windows branch
  on a Mac with a fake `run`.
- **Data folders come from `CCD_DATA_DIR`** in tests, never from your real
  app data.

What unit tests cannot reach: the IPC handlers (`src/main/ipc/*.js`) inside
real Electron (`ipc.test.js` runs them against a stand-in), the DOM-bound renderer
files, and the `WINDOWS` branches of `procs.js` (fixed when the module
loads). The smoke test covers the first two on macOS. The Windows branches
need a real Windows PC.

### Smoke test (`npm run smoke`)

`tools/smoke.mjs` launches the real app with a throwaway data folder,
drives the renderer through the DevTools protocol, and runs tiny real
chats on Haiku in a temporary folder: a streamed reply, an edit behind a
permission card, a fork, a background chat. It then checks that closing
every chat leaves no Claude Code process behind. Add `-- --review` to
include a diff review (about 2 cents).

The chats use your real `~/.claude`, so their transcripts land in
`~/.claude/projects/<encoded ccd-smoke-run-* folder>`. At the end, even
after a failure or Ctrl-C, the test closes every chat's process (kept idle
ones included, since a live CLI can write a deleted transcript again), quits the
app, and deletes that whole folder. Each run first sweeps the folders of
earlier runs whose process is gone. Providers with their own config
folder (e.g. `~/.claude-databricks`) are cleaned and swept the same way, and
stale `ccd-smoke-data-*` folders in the temp folder are swept (owner pid
dead, or no marker and over 24 hours old). Scripts that drive the app the same
way should copy this cleanup.

### Token check (`npm run check:tokens`)

`tools/live-tokens.js` runs real chats through the app's runner against
`tools/test-mcp.js`, a local MCP server that returns synthetic large
replies. It checks the compaction window, connectors switched off before
the first turn, sub-agent model and brief, the Bash output limit, and
reply compression with its saved full copy.

## Building

| Command | Output |
|---|---|
| `npm run dist` | `dist/mac-arm64/Claude Code.app` |
| `npm run install:app` | Builds, replaces `/Applications/Claude Code.app`, removes `dist/` |
| `npm run dist:win` | `dist/Claude Code-Setup-<version>.exe` and a portable zip, buildable from a Mac |

`dist:win` first runs `tools/fetch-cli.js win32-x64`, because npm installs
only the host's CLI binary. Builds are unsigned, so macOS Gatekeeper and
Windows SmartScreen warn on first launch.

To check a build, list the archive with the locally installed tool
(`npx asar list "dist/mac-arm64/Claude Code.app/Contents/Resources/app.asar"`),
and confirm the CLI binary is under `app.asar.unpacked`, not inside it.

## Practices

### Code

- **Main process is CommonJS** with `'use strict'`. The Agent SDK is ESM
  only, so it is loaded once through a cached dynamic `import()`.
- **The Agent SDK is pinned to an exact version** because the held-message card uses SDK control calls that are not in its public types (`decideHeldPeerMessage`, `setPeerDelivery`). Re-check that card before bumping it. Chat names use another one, the Query's `renameSession(title, sessionId, source)` (`rename_session`): re-check that a rename still reaches both the sidebar and Claude Code's live-session `name` (the smoke check does).
- **Every module opens with a comment that says why it exists**: the
  problem it solves and the trap it avoids. Keep it current when the module
  changes.
- **Comments explain reasons**, only where the code does not show them.
  JSDoc on exported functions: what goes in, what comes out.
- **Small modules with pure functions.** Side effects (files, processes,
  the SDK) sit at the edges, passed in where a test needs to replace them.
- **Readable names and plain-language messages.** Errors and notices say
  what happened and what to do, for example
  `{ reason, remedy }`.

### IPC

- Each renderer call is one channel in `src/main/ipc/*.js` (registered with
  `handle` from `ipc/common.js`) and one function in `preload.js`. Nothing else crosses the bridge.
- Handlers return `{ ok: true, … }` or `{ ok: false, error, remedy? }`
  (`fail(err)`). They never throw at the renderer.
- Handlers check the renderer's input (types, lengths, allowed values)
  before using it. The renderer shows untrusted model output, so it is not
  trusted either.

### Security

- Secrets are decrypted only in main and go straight into the CLI's
  environment. They are never sent to the renderer, logged or written in
  plain text.
- Model output is escaped before any markup is added (`markdown.js`). Links
  open in the system browser, and only `http(s)` links.
- Keep the renderer sandboxed with context isolation and the strict CSP in
  `index.html`. Do not load remote content.
- Never write to Claude Desktop's stores. Write to Claude Code's history only
  through the SDK, except archiving, which deletes an original only after
  its compressed copy reads back identical.

### Processes

- Start every long-running child through `procs.spawnTracked`, so it is
  recorded and stopped with its whole tree.
- Pass `windowsHide: true` to `execFile` and `spawn`, so no console window
  flashes on Windows.
- Helper sub-agents go through `subagents.js`: one at a time, no MCP, no
  `CLAUDE.md`, a cheap model, never editing files.

### Cross-platform

- OS differences belong in `platform.js` (main) or `paths.js` (renderer).
  Do not branch on `process.platform` elsewhere unless the difference is
  only UI, such as menus or the title bar.
- Split paths on both `/` and `\` (`Paths.pathParts`). Show shortcuts
  through `keyLabel`, which turns ⌘ into Ctrl off a Mac.

### Cost

Every token-related change is measured, not assumed. Run
`npm run check:tokens` before and after, and note the effect in the commit.

## Recipes

### Add an IPC call

1. `src/main/ipc/<area>.js`: `handle('area:verb', …)`. Check the input,
   return `{ ok, … }`.
2. `preload.js`: add `name: invoke('area:verb')` to `window.api`.
3. Renderer: call `bridge.name(...)` and handle `ok: false`.

### Add a conversation event

1. `messages.js`: emit `{ kind: 'new-kind', …, lane }` from `translate`, or
   from `chat-cards.js`, `chat-options.js` or `runner.js` for events outside
   the message stream. `test/event-kinds.test.js` scans these files.
2. `boot.js`: add a `case 'new-kind'` to `handleConversationEvent`.
3. If a chat in the background needs to react (status, notification),
   handle it in `bufferEvent` in `chat-background.js` too.

### Add a setting

1. Add one entry to `PREF_SCHEMA` in `src/main/prefs.js`: its default, its
   `check` (allowed values or type), and `cost: true` if a chat process needs
   it. That table builds `costPrefs()`, `rendererPrefs()` (what bootstrap
   sends) and `RENDERER_PREFS` (what the renderer may write). Do not repeat
   the default anywhere else.
2. Renderer: add the control to `index.html`; for a select, add a row to
   `SELECT_SETTINGS` in `boot-wiring.js`. Read the value from bootstrap with no
   default of its own, and save it with `bridge.setPrefs({ key })`. It lands in
   `prefs.json`.
3. If a chat process needs it, take it in the `Conversation` constructor.

### Add a module

- Main: header comment, `module.exports` at the end, a test in
  `test/<name>.test.js`.
- Renderer, pure: UMD wrapper, a `<script>` tag in `index.html` before
  `core.js`, and a test.
- Renderer, DOM: a `<script>` tag in `index.html` before `boot.js`. Define
  functions only; `boot.js` wires them up.

## Commits

- The subject says what changed for the user, in plain words: *Stop what
  Claude Code leaves running when it exits on its own on Windows*.
- The body lists the changes by area and says what tests were added or run.
- No attribution, co-author or "generated with" lines.
- Commit to `main` locally. Push only on purpose: the `origin` remote is a
  public GitHub repository.
- Keep internal notes in `internal/`, which is git-ignored, and keep
  company-specific setup out of code, comments and commit messages.
  Providers are generic: subscription, API key, Bedrock, Vertex, gateway.

## Docs

| Change | Update |
|---|---|
| Something users see or do | [README](../README.md) |
| A module, the chat flow, stored data or a design decision | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Workflow, tests, build or practices | this file |
| Why a module exists | its header comment |
