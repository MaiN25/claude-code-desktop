'use strict';
/**
 * Leftover git worktrees: finding them, and removing only the safe ones.
 *
 * Chats that work in a worktree leave it behind when they finish. Across a
 * few weeks that is dozens of checkouts and gigabytes. A worktree is offered
 * for removal only when nothing in it can be lost:
 *  - no uncommitted changes (git refuses to remove those anyway), and
 *  - no commits that are not on a remote branch, and
 *  - no chat in this window is running in it.
 * A worktree whose folder is already gone is offered for pruning, which only
 * drops git's record of it. Removal uses `git worktree remove` without
 * --force, so git itself re-checks the first rule.
 *
 * The user can override that for a worktree they pick by hand (`force: true`
 * on its item): uncommitted changes are then discarded and unpushed commits
 * are left only on their branch. A chat running in it, or a lock, still
 * blocks removal.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** Run git in `cwd`: { ok, out, err }, never rejecting. */
function git(args, cwd, { timeout = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || err?.message || '').trim() }),
    );
  });
}

const du = (dir) => require('./platform').dirSize(dir);

/** The main checkout of the repo a folder belongs to, or null. */
async function repoOf(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const r = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
  return r.ok ? path.dirname(r.out) : null;
}

function parsePorcelain(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const get = (key) => (block.match(new RegExp(`^${key} (.*)$`, 'm')) || [])[1] || null;
      return {
        path: get('worktree'),
        head: get('HEAD'),
        branch: (get('branch') || '').replace(/^refs\/heads\//, '') || null,
        detached: /^detached$/m.test(block),
        locked: /^locked/m.test(block),
        prunable: /^prunable/m.test(block),
      };
    });
}

/**
 * Every worktree of every repo your chats used, with whether it is safe to
 * remove and why not when it is not.
 * @param {Array<{cwd:string,title:string,sessionId:string,profileId:string,lastModified:number}>} sessions
 * @param {{running:Set<string>}} opts  cwds of chats running now
 */
async function scan(sessions, { running = new Set() } = {}) {
  const repos = new Set();
  for (const cwd of new Set(sessions.map((s) => s.cwd).filter(Boolean))) {
    const repo = await repoOf(cwd);
    if (repo) repos.add(repo);
  }
  const items = [];
  for (const repo of repos) {
    const list = await git(['worktree', 'list', '--porcelain'], repo);
    if (!list.ok) continue;
    for (const wt of parsePorcelain(list.out).slice(1)) {
      const inside = (cwd) => cwd === wt.path || cwd?.startsWith(`${wt.path}/`);
      const chats = sessions.filter((s) => inside(s.cwd)).map((s) => ({ title: s.title, key: `${s.profileId}:${s.sessionId}`, lastModified: s.lastModified }));
      const item = { repo, ...wt, chats, exists: fs.existsSync(wt.path), size: null, dirty: 0, unpushed: 0, reasons: [] };
      if (!item.exists) {
        item.action = 'prune';
        items.push(item);
        continue;
      }
      const status = await git(['status', '--porcelain'], wt.path);
      item.dirty = status.ok ? status.out.split('\n').filter(Boolean).length : 0;
      const ahead = await git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], wt.path);
      item.unpushed = ahead.ok ? Number(ahead.out) || 0 : 0;
      if (!status.ok) item.reasons.push('git could not read it');
      if (item.dirty) item.reasons.push(`${item.dirty} uncommitted change${item.dirty === 1 ? '' : 's'}`);
      if (item.unpushed) item.reasons.push(`${item.unpushed} commit${item.unpushed === 1 ? '' : 's'} not on any remote`);
      if (item.locked) item.reasons.push('locked');
      const busy = [...running].some(inside);
      if (busy) item.reasons.push('a chat is running in it');
      item.blocked = busy || wt.locked;
      item.action = item.reasons.length ? 'keep' : 'remove';
      item.size = await du(wt.path);
      try {
        item.lastActivity = fs.statSync(wt.path).mtimeMs;
      } catch {
        item.lastActivity = null;
      }
      items.push(item);
    }
  }
  const removable = items.filter((i) => i.action === 'remove');
  return {
    items,
    repos: repos.size,
    removableCount: removable.length + items.filter((i) => i.action === 'prune').length,
    removableBytes: removable.reduce((n, i) => n + (i.size || 0), 0),
  };
}

/**
 * Remove the given worktrees ({repo, path, branch, force?}). Without `force`
 * git refuses a worktree with changes and unpushed commits stop it. With it,
 * the user has chosen to discard uncommitted changes; unpushed commits stay
 * on the branch. With `deleteBranches`, a branch is deleted only with
 * `git branch -d`, which refuses one that is not merged.
 */
async function remove(items, { deleteBranches = false, running = new Set() } = {}) {
  const results = [];
  const repos = new Set();
  for (const it of items) {
    repos.add(it.repo);
    if (running.has(it.path)) {
      results.push({ path: it.path, ok: false, error: 'a running chat is using this folder' });
      continue;
    }
    if (!fs.existsSync(it.path)) {
      results.push({ path: it.path, ok: true, pruned: true });
      continue;
    }
    // Re-check at removal time: the scan may be minutes old.
    if (!it.force) {
      const ahead = await git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], it.path);
      if (!ahead.ok || Number(ahead.out) > 0) {
        results.push({ path: it.path, ok: false, error: 'has commits that are not on any remote' });
        continue;
      }
    }
    const r = await git(['worktree', 'remove', ...(it.force ? ['--force'] : []), it.path], it.repo);
    const result = { path: it.path, ok: r.ok, error: r.ok ? null : r.err };
    if (r.ok && deleteBranches && it.branch) {
      const b = await git(['branch', '-d', it.branch], it.repo);
      result.branchDeleted = b.ok;
    }
    results.push(result);
  }
  for (const repo of repos) await git(['worktree', 'prune'], repo);
  return results;
}

module.exports = { scan, remove, parsePorcelain, git };
