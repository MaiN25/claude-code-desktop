'use strict';
/**
 * Chats vs. transcripts.
 *
 * The SDK lists *transcripts*, and one conversation can own several: every
 * compaction or resume starts a new CLI session id, writing a new JSONL. A chat
 * that compacted four times therefore appeared in the sidebar five times, under
 * the same title, which is exactly what it looked like — the same session over
 * and over.
 *
 * The desktop app's own session store is the only place that records the link,
 * as `priorCliSessionIds` on the current leg. There is more than one store
 * (`Claude`, `Claude-3p`, …), so all of them are read and merged.
 *
 * Reading them means parsing every record file (hundreds, tens of
 * milliseconds, on the main process), and every listing, transcript and
 * search needs the result. So it is kept until the folder watcher sees a
 * store change (`invalidate`), with a time limit in case it misses one.
 */

const fs = require('fs');
const path = require('path');

// ~/Library/Application Support on macOS, %APPDATA% on Windows.
const SUPPORT = require('./platform').appDataRoot();

/** Every `claude-code-sessions` directory under a `Claude…` support folder. */
function storeDirs() {
  let names = [];
  try {
    names = fs.readdirSync(SUPPORT);
  } catch {
    return [];
  }
  return names
    .filter((n) => n === 'Claude' || n.startsWith('Claude-') || n.startsWith('Claude '))
    .map((n) => path.join(SUPPORT, n, 'claude-code-sessions'))
    .filter((d) => {
      try {
        return fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
}

function* recordFiles(stores) {
  // Layout is <store>/<accountId>/<workspaceId>/local_<uuid>.json.
  for (const store of stores) {
    for (const account of safeDirs(store)) {
      for (const workspace of safeDirs(path.join(store, account))) {
        const dir = path.join(store, account, workspace);
        let files = [];
        try {
          files = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const f of files) if (f.endsWith('.json')) yield path.join(dir, f);
      }
    }
  }
}

function safeDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** The last read of every store, and when it was made. */
let cached = null;
let cachedAt = 0;
const CACHE_MS = 60_000;

/** Forget the last read: a store changed. Called by the folder watcher. */
function invalidate() {
  cached = null;
}

/**
 * Every store, read once and kept (see the top of this file). Treat the
 * result as read-only: callers share it.
 *
 * `legOf` maps a prior leg's CLI session id to the newer leg that superseded it.
 * `meta` carries what the store knows and a transcript may not — chiefly the
 * working directory, which is why a live chat could land in "(no folder)".
 * `records` maps each record file's path to its CLI session id.
 *
 * `stores` reads those store folders instead, now, without the cache.
 */
function readChats({ stores = null } = {}) {
  if (stores) return readStores(stores);
  if (!cached || Date.now() - cachedAt > CACHE_MS) {
    cached = readStores(storeDirs());
    cachedAt = Date.now();
  }
  return cached;
}

function readStores(stores) {
  const legOf = new Map();
  const meta = new Map();
  const records = new Map();
  for (const file of recordFiles(stores)) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // A half-written record is not a reason to lose the rest.
    }
    const current = record && record.cliSessionId;
    if (!current || typeof current !== 'string') continue;
    records.set(file, current);
    meta.set(current, {
      title: typeof record.title === 'string' ? record.title : null,
      // `user` means a title typed in Claude Desktop rather than one the CLI
      // summarised. It is the one piece of naming the person did themselves,
      // so it outranks anything derived here.
      titleIsUserSet: record.titleSource === 'user',
      cwd: typeof record.cwd === 'string' ? record.cwd : null,
      archived: record.isArchived === true,
    });
    const priors = Array.isArray(record.priorCliSessionIds) ? record.priorCliSessionIds : [];
    for (const prior of priors) {
      if (typeof prior === 'string' && prior && prior !== current) legOf.set(prior, current);
    }
  }
  return { legOf, meta, records };
}

const MAX_CHAIN = 64;

/**
 * The newest leg a chain ends at, following `prior -> current` links. The seen
 * set caps a corrupt store that points two legs at each other.
 */
function chainId(sessionId, legOf) {
  let current = sessionId;
  const seen = new Set([current]);
  for (let i = 0; i < MAX_CHAIN && legOf.has(current); i += 1) {
    const next = legOf.get(current);
    if (seen.has(next)) break;
    seen.add(next);
    current = next;
  }
  return current;
}

/**
 * One row per conversation. Legs are grouped by the chain they belong to and
 * represented by their newest member — the one whose transcript a resume would
 * continue. The row reports how many legs it stands for, so nothing is hidden
 * silently, and a chain whose newest leg is missing from the list still shows
 * its newest *present* leg rather than disappearing.
 */
function collapseLegs(sessions, legOf, meta = new Map()) {
  const groups = new Map();
  for (const session of sessions) {
    const key = `${session.profileId}:${chainId(session.sessionId, legOf)}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(session);
    else groups.set(key, [session]);
  }

  const out = [];
  for (const bucket of groups.values()) {
    const newest = bucket.reduce((a, b) => (b.lastModified > a.lastModified ? b : a));
    // Legs run in sequence, each replaying part of the one before it, so the
    // live leg is the only one holding the newest messages. Size is no guide:
    // in one chain here an older leg was 1.6% larger and ended two days
    // earlier, and the transcript view shows the last 400 messages anyway.
    // The store names the live leg, so trust that and fall back to recency.
    const head = chainId(bucket[0].sessionId, legOf);
    const current = bucket.find((s) => s.sessionId === head) || newest;
    const row = { ...current };
    if (bucket.length > 1) {
      row.legs = bucket.length;
      // Older legs are where the folder was recorded when one leg lost it.
      if (!row.cwd) {
        const withCwd = bucket.filter((s) => s.cwd).sort((a, b) => b.lastModified - a.lastModified)[0];
        if (withCwd) row.cwd = withCwd.cwd;
      }
      // A compaction leg's first prompt is the boilerplate "This session is
      // being continued…", which makes a useless title; prefer a leg that
      // starts with something the user actually typed.
      if (/^This session is being continued/.test(row.title || '')) {
        const better = bucket
          .filter((s) => s.title && !/^This session is being continued/.test(s.title))
          .sort((a, b) => (b.fileSize || 0) - (a.fileSize || 0))[0];
        if (better) row.title = better.title;
      }
    }
    // What Claude Desktop knows about this chat, which was being read and then
    // dropped: a title the person typed there, and whether they archived it.
    const known = meta.get(row.sessionId);
    if (known) {
      if (!row.cwd && known.cwd) row.cwd = known.cwd;
      if (known.titleIsUserSet && known.title) row.title = known.title;
      if (known.archived) row.archivedInDesktop = true;
    }
    out.push(row);
  }
  return out.sort((a, b) => b.lastModified - a.lastModified);
}

/**
 * Every leg of one chat, oldest first.
 *
 * `legOf` points each prior leg at its successor, so the chain is walked
 * backwards from the head by inverting it. A chat that compacted three times
 * has four legs, and only the live one is in the sidebar — the rest hold the
 * conversation that came before.
 */
function chainLegs(headId, legOf) {
  const priorsOf = new Map();
  for (const [prior, current] of legOf) {
    if (!priorsOf.has(current)) priorsOf.set(current, []);
    priorsOf.get(current).push(prior);
  }
  const legs = [];
  const seen = new Set();
  const walk = (id) => {
    if (seen.has(id) || seen.size > MAX_CHAIN) return;
    seen.add(id);
    for (const prior of priorsOf.get(id) || []) walk(prior);
    legs.push(id);
  };
  walk(headId);
  return legs;
}

module.exports = { readChats, invalidate, collapseLegs, chainId, chainLegs, storeDirs };
