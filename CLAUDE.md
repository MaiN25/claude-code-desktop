# Claude Code Desktop

An Electron app that runs Claude Code chats through the Agent SDK.

Read before changing code:

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, the chat flow, stored data, design decisions
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): workflow, tests, builds, practices, recipes

Rules that matter most:

1. Run `npm test` after every change, and `npm run smoke` after renderer or chat-lifecycle changes.
2. Never run `npm run install:app` or `npm run dist` while files are being edited: it corrupts `app.asar`.
3. Secrets stay in the main process. Model output is untrusted. Never write to Claude Desktop's stores.
4. OS differences go in `src/main/platform.js` or `src/renderer/paths.js`.
5. Commit locally with no attribution lines. Push only when asked: `origin` is public.
