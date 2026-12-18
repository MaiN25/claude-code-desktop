# Audit: claude-code-desktop (v0.1.0)

Date: 2026-12-11. Scope: all of `src/`, `package.json`, build setup. Tests: 104/104 pass. `npm audit`: 0 vulnerabilities.

Measured on this machine (3.9 GB of history, 1,654 transcripts, 52 over 10 MB):

| Operation | Time |
|---|---|
| Session tree scan, cold (`links.hierarchy`) | 3,552 ms |
| Session tree scan, warm | 5 ms |
| Sidebar listing, both profiles (`sessions.listAll`, 300 rows) | 122–191 ms |
| Largest transcript (25.9 MB), sync read + parse on main process | 67 ms |

## Status (2026-12-11, branch `fix/security-hardening`)

| # | Finding | Status |
|---|---|---|
| 1 | No git | Fixed: repo created, local only |
| 2 | Electron 34 | Fixed: Electron 45.7.0, builder 26.18.1, SDK 0.3.341 |
| 3 | Sandbox off | Fixed: sandbox on, http(s)-only links, in-window navigation blocked |
| 4 | Sidebar rescans during own chats | Fixed: own transcript writes ignored; identical lists and trees not redrawn |
| 5 | Streaming re-renders whole reply | Fixed: finished paragraphs render once; one full render at the end |
| - | Prefs written on every resize | Fixed: debounced |
| - | Startup rewrites provider files | Fixed: health check is read-only |
| - | Sync transcript read | Fixed: async read |
| - | Tree scans unhealthy profiles | No change: a missing profile costs nothing to scan |
| - | `withProfile` env swap leaks | No change: `resolveProfile` already strips `CLAUDE_CONFIG_DIR` |
| - | `app.js` size | Not done: split later, separately |
| - | Unsigned app | Not done: needs your signing decision |

## Ranked fixes

### 1. Put the project under git (5 minutes)
No `.git` folder. One bad edit or `rm` loses the app. `.gitignore` already exists.

```bash
cd ~/code/claude-code-desktop && git init && git add -A && git commit -m "Initial commit"
```

### 2. Upgrade Electron 34 → current (1–2 hours)
Installed `electron@34.5.8`; latest is 45.7.0. Electron supports only the newest three majors, so 34 gets no Chromium security patches. The app renders model output and opens links, so this matters. Also bump `electron-builder` 25 → 26 and `@anthropic-ai/claude-agent-sdk` 0.3.337 → 0.3.341. Re-run `npm test` and smoke-test streaming, permissions and resume.

### 3. Turn on the renderer sandbox (10 minutes)
`src/main/main.js:62` sets `sandbox: false`. `preload.js` uses only `contextBridge` and `ipcRenderer`, both available in a sandboxed preload. Set `sandbox: true`.

Add defense-in-depth in `createWindow` (`src/main/main.js:79`):
- Block in-window navigation: `webContents.on('will-navigate', e => e.preventDefault())`.
- Only open `http:`/`https:` in `setWindowOpenHandler` before calling `shell.openExternal`.

### 4. Stop re-scanning history on every write during your own chats (1–2 hours)
`watch.js` fires every ~1.2 s while any transcript is written, including the chat running in this window. Each fire runs `refreshSessions()` (listing ≈120–190 ms) plus `sessions:tree`, which re-streams the active transcript (up to 26 MB here), then rebuilds the whole sidebar DOM (`app.js:2172`).
- Skip refresh when the only changed file belongs to a chat this window is running; update that row from the live `turn-end` event instead.
- Raise the debounce while a turn is in flight (e.g. 5 s).
- Diff sidebar rows instead of `innerHTML = ''` + full rebuild.

### 5. Make streaming render incremental (2–3 hours)
`paintStream` (`app.js:554`) re-parses the full markdown and replaces the bubble's `innerHTML` on every animation frame. Cost grows with reply length (quadratic over a long answer), and text selection is lost mid-stream. Render only the trailing open block: keep sealed paragraphs/fences as DOM, re-render the last block.

## Smaller items

| Item | Where | Fix |
|---|---|---|
| Prefs written to disk on every `resize` event (dozens/sec while dragging) | `main.js:68` | Debounce, or save on `close`/`resized` |
| Startup runs `python3` and Keychain `security` synchronously for both profiles, and rewrites the gateway provider shared JSON files, just to show health | `profiles.js:222`, `main.js:214` | Make `profileHealth` read-only and async; write shared files only on `conv:start` |
| Transcript load reads every leg with `readFileSync` on the main process | `sessions.js:296` | Stream with `readline` (as `links.js` already does) so the UI never blocks on a big chat |
| `sessions:tree` always scans both profiles, even if gateway provider is unhealthy | `main.js:284` | Skip profiles whose `profileHealth` is not ok |
| `withProfile` mutates the global `process.env.CLAUDE_CONFIG_DIR`; any spawn during that window (e.g. `git` in `env:info`) inherits the wrong value | `sessions.js:27` | Pass an explicit `env` to `execFile`, or check whether the SDK now accepts a config dir option |
| `app.js` is 3,047 lines in one file | `src/renderer/app.js` | Split into sidebar, transcript, composer, panel modules (no bundler needed: multiple `<script>` tags, as `markdown.js` already does) |
| App is unsigned (`TeamIdentifier=not set`) | build | Ad-hoc sign at least (`codesign -s -`) so Gatekeeper and Keychain prompts stay stable across rebuilds |

## What is already good
- Context isolation on, node integration off, strict CSP (`default-src 'none'`).
- Markdown renderer escapes before adding tags and allows only `http(s)` links; tested.
- gateway provider token stays in the main process and never reaches the renderer; shared config files written at mode 600.
- Refresh passes are serialized and coalesced (`refreshInFlight`/`refreshQueued`).
- Tree scan caches by mtime + size: warm scan is 5 ms.

## Round 2: ideas (2026-12-11)

Checked against the code on `fix/security-hardening` (`f0e27a9`). Times are for one person working in this repo.

### A. Things that look broken today (done 2026-12-11)

| # | Gap | Evidence | Fix | Time |
|---|---|---|---|---|
| A1 | Claude's questions can't be answered | No `AskUserQuestion` handling anywhere; it lands as a generic Allow/Deny card | Render the questions as option buttons plus "Other"; return `updatedInput.answers` (question → answer) from `canUseTool` | 1 h |
| A2 | Plan mode approval is raw JSON | No `ExitPlanMode` handling; the plan shows as JSON in a permission card | Render the plan as markdown with "Approve plan" / "Keep planning" | 45 min |
| A3 | Can't type while Claude works | `send()` returns when `state.busy`, though the input queue already accepts mid-turn messages | Allow sending while busy; show the message as queued | 30 min |
| A4 | Draft lost when switching chats | No per-chat draft storage | Keep a draft per session key in memory, plus prefs on quit | 20 min |
| A5 | Edit/Write permission cards show JSON | `addPermissionRequest` prints `summarizeTool` or JSON | Reuse `diffView` so you approve the actual change | 15 min |

### B. Features that would change how it feels

1. **Background chats** (half a day): keep a reply running when you open another chat. The main process already holds a `Map` of conversations; only the renderer assumes one. The sidebar shows a live dot for chats still working.
2. **Turn-finished notification** (30 min): a system notification and dock badge when a reply ends while the window isn't focused.
3. **Task checklist** (1 h): render `TodoWrite` as a checklist pinned above the composer, the way this app shows a plan.
4. **Slash-command menu** (1 h): `init` already sends `slashCommands`, and nothing uses them. Type `/` to get a filtered list.
5. **Fork or rewind from any message** (half a day): the SDK offers `forkSession` and `resumeSessionAt`.

### C. Token savings, round 2

1. **Per-chat budget cap** (30 min): pass `maxBudgetUsd` from a setting; the turn stops with a clear notice when it's reached.
2. **Connector toggles per chat** (done): the context panel already shows MCP tool tokens; let a chat start with only the servers it needs.
3. **Spend view** (done): cost per chat in the info panel, plus a running weekly total from turn results.

### D. Code health

1. Split the 3,000-line `app.js` into sidebar, transcript, composer and panel scripts (half a day).
2. Renderer tests under jsdom for turn grouping, streaming and the sidebar sections (2 h).
3. ⌘K quick switcher and ↑/↓ keyboard navigation in the sidebar (1–2 h).
4. Full-text search across transcripts, cached in the main process (2–3 h).

## Round 3: stripped-down sub-agents (approved 2026-12-11, via the side chat)

Design rules. Every sub-agent is a one-shot SDK `query()` with:
- `strictMcpConfig: true` and no MCP servers (or only the ones the job needs)
- a minimal `allowedTools` (Read/Grep/Glob, or none) and `settingSources: []`, so no CLAUDE.md, plugins or skills load
- an explicit cheap model (Haiku, or Sonnet when reading code) at `effort: 'low'`, plus a small `maxTurns`
- `persistSession: false`, so it never appears in the sidebar
- a short result handed back to the main chat

Use one only for narrow, read-heavy jobs with a small result. Never for edits to files the main chat is touching.

| # | Feature | Sub-agent | Time | Status |
|---|---|---|---|---|
| S1 | Chat titles and sidebar summaries | Haiku, no tools, first few messages as input | 1–2 h | Done: `titleChat` in `src/main/subagents.js`, `notes.js` |
| S2 | "Review this diff" button on edit cards | Sonnet, Read/Grep/Glob only; posts a short review into the chat | 2 h | Done: `reviewDiff` in `src/main/subagents.js`, `transcript-tools.js` |
| S3 | Full-text search across past chats | Haiku, Read/Grep over transcripts; returns matches so they never load into the main chat | 3 h | Done: `rankSearch` in `src/main/subagents.js`, `session-search.js`, `sidebar.js` |

Status checked 2026-12-18: all three are built and wired. No unit test calls their model jobs, and they have not been exercised in the running app.
