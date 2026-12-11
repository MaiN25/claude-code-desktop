'use strict';
/**
 * Session hierarchy: which sessions a session started.
 *
 * Claude Code's "linked sessions" are full sessions of their own, not subagents.
 * A parent starts one with `mcp__ccd_session__start_session`, and the tool
 * result records the child's title, host id and nickname:
 *
 *   Started session "PR 3: events…" (session_id: local_22cbdd26-…, name: pr3-events)
 *
 * That host id is not the child's transcript id. The live-session registry at
 * <config>/sessions/<pid>.json carries both (`hostSessionId` and `sessionId`),
 * so it resolves one to the other; for children whose process has exited the
 * recorded title is matched against the session list instead.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const profiles = require('./profiles');

/** A provider's config folder, or '' when it is not set up. */
const configDirFor = (profileId) => {
  const provider = profiles.getProvider(profileId);
  return provider ? profiles.configDirOf(provider) : '';
};

/**
 * Marker a raw line must contain before it is worth parsing as JSON. No quote:
 * in the stored JSONL the result's quotes are escaped (`Started session \\"…`),
 * so a quoted marker would never match.
 */
const MARKER = 'Started session';
const STARTED = /Started session "([^"]+)" \(session_id: (local_[0-9a-fA-F-]+)(?:, name: ([^)]+))?\)/g;

/** path -> { mtimeMs, size, children } */
const fileCache = new Map();

/** Live sessions known to this config dir, newest record per host id. */
function readRegistry(profileId) {
  const dir = path.join(configDirFor(profileId), 'sessions');
  const byHostId = new Map();
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return byHostId;
  }
  for (const file of files) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (!entry?.sessionId) continue;
      const record = {
        sessionId: entry.sessionId,
        hostSessionId: entry.hostSessionId || null,
        cwd: entry.cwd || null,
        name: entry.name || null,
        status: entry.status || null,
        kind: entry.kind || null,
        updatedAt: entry.updatedAt || entry.startedAt || 0,
        pid: entry.pid,
      };
      if (!record.hostSessionId) continue;
      const seen = byHostId.get(record.hostSessionId);
      if (!seen || record.updatedAt >= seen.updatedAt) byHostId.set(record.hostSessionId, record);
    } catch {
      /* a half-written registry file is not fatal */
    }
  }
  return byHostId;
}

/** Extract the spawn records from one transcript, caching on mtime and size. */
async function childrenOf(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.children;

  const found = new Map();
  await new Promise((resolve) => {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    lines.on('line', (line) => {
      // Cheap reject first: only a tiny fraction of lines can match.
      if (!line.includes(MARKER)) return;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (block?.type !== 'tool_result') continue;
        const text =
          typeof block.content === 'string'
            ? block.content
            : (Array.isArray(block.content) ? block.content : [])
                .filter((b) => b?.type === 'text')
                .map((b) => b.text)
                .join('\n');
        if (!text || !text.includes(MARKER)) continue;
        STARTED.lastIndex = 0;
        let match;
        while ((match = STARTED.exec(text))) {
          // The same spawn is re-recorded when a session is resumed.
          found.set(match[2], { title: match[1], hostId: match[2], nickname: match[3] || null });
        }
      }
    });
    lines.on('close', resolve);
    stream.on('error', resolve);
  });

  const children = [...found.values()];
  fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, children });
  return children;
}

/** Every transcript file in a profile, as { sessionId, file }. */
function transcriptFiles(profileId) {
  const root = path.join(configDirFor(profileId), 'projects');
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const dir of dirs) {
    const full = path.join(root, dir.name);
    let files = [];
    try {
      files = fs.readdirSync(full).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const file of files) {
      out.push({ sessionId: path.basename(file, '.jsonl'), file: path.join(full, file) });
    }
  }
  return out;
}

/**
 * Parent -> children for one profile, with every child resolved to a real
 * session id where possible.
 *
 * @param {string} profileId
 * @param {Array<{sessionId:string,title:string}>} sessions  from sessions.listForProfile
 */
async function hierarchy(profileId, sessions = []) {
  const registry = readRegistry(profileId);
  const known = new Set(sessions.map((s) => s.sessionId));
  const byTitle = new Map();
  for (const s of sessions) {
    // Newest session wins a duplicated title.
    const seen = byTitle.get(s.title);
    if (!seen || s.lastModified > seen.lastModified) byTitle.set(s.title, s);
  }

  const parents = new Map(); // parentSessionId -> children[]
  const childToParent = new Map();

  const files = transcriptFiles(profileId);
  const results = await Promise.all(
    files.map(async (entry) => ({ entry, children: await childrenOf(entry.file) })),
  );

  for (const { entry, children } of results) {
    if (!children.length) continue;
    const resolved = [];
    for (const child of children) {
      const record = registry.get(child.hostId);
      let sessionId = record?.sessionId || null;
      let status = record?.status || null;
      let cwd = record?.cwd || null;

      // The process may be gone; fall back to the title it was started with.
      if (!sessionId || !known.has(sessionId)) {
        const byName = byTitle.get(child.title);
        if (byName) {
          sessionId = byName.sessionId;
          cwd = cwd || byName.cwd;
        }
      }
      if (!sessionId || !known.has(sessionId)) continue;
      if (sessionId === entry.sessionId) continue; // never parent itself
      resolved.push({ ...child, sessionId, status, cwd, live: Boolean(record) });
    }
    if (!resolved.length) continue;
    parents.set(entry.sessionId, resolved);
    for (const child of resolved) {
      // First parent wins, so a title collision cannot create two homes.
      if (!childToParent.has(child.sessionId)) childToParent.set(child.sessionId, entry.sessionId);
    }
  }

  // Break any cycle a title collision could still produce.
  for (const [child, parent] of childToParent) {
    let hop = parent;
    const seen = new Set([child]);
    while (hop && !seen.has(hop)) {
      seen.add(hop);
      hop = childToParent.get(hop);
    }
    if (hop) {
      childToParent.delete(child);
      const siblings = parents.get(parent);
      if (siblings) parents.set(parent, siblings.filter((c) => c.sessionId !== child));
    }
  }

  return {
    parents: [...parents.entries()].map(([sessionId, children]) => ({ sessionId, children })),
    childToParent: [...childToParent.entries()].map(([child, parent]) => ({ child, parent })),
    liveStatus: [...registry.values()].map((r) => ({
      sessionId: r.sessionId,
      status: r.status,
      name: r.name,
    })),
  };
}

/**
 * Marker for a transcript line carrying the turn's tool definitions. The CLI
 * emits no `system/init` into the transcript — that message is produced live at
 * the start of each turn — but it does record an `attachment` entry holding the
 * exact tool list sent to the model, which is the same set.
 */
const TOOLS_MARKER = '"tools":[{"name":';

/**
 * Tool count for a saved session, so an opened chat can report it before any
 * turn has run. Returns null when the session never recorded a tool list.
 */
async function toolCount(profileId, sessionId) {
  const entry = transcriptFiles(profileId).find((f) => f.sessionId === sessionId);
  if (!entry) return null;

  // Keep the newest match, preferring the main thread: a subagent's turn
  // records its own, narrower tool set.
  let main = null;
  let any = null;
  await new Promise((resolve) => {
    const stream = fs.createReadStream(entry.file, { encoding: 'utf8' });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.includes(TOOLS_MARKER)) return;
      any = line;
      if (!line.includes('"isSidechain":true')) main = line;
    });
    lines.on('close', resolve);
    stream.on('error', resolve);
  });

  for (const line of [main, any]) {
    if (!line) continue;
    try {
      const tools = JSON.parse(line)?.attachment?.tools;
      if (Array.isArray(tools) && tools.length) return tools.length;
    } catch {
      /* a torn final line is not fatal */
    }
  }
  return null;
}

module.exports = { hierarchy, readRegistry, childrenOf, toolCount };
