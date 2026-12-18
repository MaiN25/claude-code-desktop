'use strict';
/*
 * Notices when chat history changes outside this window.
 *
 * The sidebar used to refresh only at launch, on the Refresh button, and around
 * the app's own turns, so a chat run in a terminal, in Claude Desktop, or in a
 * second window of this app stayed invisible until a manual reload.
 *
 * Two kinds of directory matter: the transcripts under each profile's
 * `projects/`, and the desktop stores that record which transcripts belong to
 * one chat. A change in either can change what the sidebar should show.
 */

const fs = require('fs');
const path = require('path');

const profiles = require('./profiles-store');
const chats = require('./chats');

/**
 * Collapses a burst of events into one call, trailing edge.
 *
 * A single turn writes to a transcript many times a second, so reacting to
 * every event would mean re-listing hundreds of sessions continuously.
 */
function debounce(fn, waitMs) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, waitMs);
  };
  wrapped.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  wrapped.pending = () => timer !== null;
  return wrapped;
}

/** Every directory whose contents can change what the sidebar shows. */
function watchedDirs() {
  const dirs = [];
  for (const profile of profiles.listProfiles()) {
    dirs.push(path.join(profile.configDir, 'projects'));
  }
  // No desktop store is survivable: storeDirs() is then empty and transcripts alone still list.
  dirs.push(...chats.storeDirs());
  return dirs.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * Calls `onChange` when history changes anywhere, debounced. Returns a stop
 * function. A directory that cannot be watched is reported and skipped rather
 * than taking the app down with it.
 */
function watchSessions(onChange, { debounceMs = 1200, log = console, ignore = () => false, dirs = null } = {}) {
  // Every file that changed during the burst. When all of them are ones the
  // caller already knows about (a chat this window is running writes its own
  // transcript several times a second), the burst is dropped: re-listing the
  // whole history for it is what made the sidebar churn during a reply.
  let changed = new Set();
  const fire = debounce(() => {
    const names = [...changed];
    changed = new Set();
    // FSEvents also reports a folder whose entries changed; the file inside is
    // reported too, so the folder alone says nothing new.
    const isDir = (name) => {
      try {
        return fs.statSync(name).isDirectory();
      } catch {
        return false;
      }
    };
    if (names.length && names.every((name) => ignore(name) || isDir(name))) return;
    onChange(names);
  }, debounceMs);
  const watchers = [];
  // A store change makes the cached read of the stores stale at once, not
  // only when the debounced listing runs.
  const stores = new Set(chats.storeDirs());
  for (const dir of dirs || watchedDirs()) {
    try {
      const watcher = fs.watch(dir, { recursive: true, persistent: false }, (_event, filename) => {
        if (stores.has(dir)) chats.invalidate();
        // FSEvents names the watched folder itself by its own basename.
        const name = filename ? String(filename) : '';
        const full = name ? path.join(dir, name) : dir;
        changed.add(name === path.basename(dir) && !fs.existsSync(full) ? dir : full);
        fire();
      });
      watcher.on('error', (err) => log.error(`[watch] ${dir}: ${err.message}`));
      watchers.push(watcher);
    } catch (err) {
      log.error(`[watch] cannot watch ${dir}: ${err.message}`);
    }
  }
  return () => {
    fire.cancel();
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Already closed; nothing to do.
      }
    }
  };
}

module.exports = { watchSessions, watchedDirs, debounce };
