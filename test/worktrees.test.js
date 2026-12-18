'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scan, remove, parsePorcelain } = require('../src/main/worktrees');

// Every temp folder this file makes is removed when it finishes.
const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
// On exit, not after the last test: killed processes can still write their
// registry into the data folder while the runner winds down.
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function fixture() {
  const root = fs.realpathSync(tmp('ccd-wt-'));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  sh(repo, 'config', 'user.email', 't@example.com');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');
  sh(repo, 'remote', 'add', 'origin', origin);
  sh(repo, 'push', '-q', 'origin', 'main');
  const wt = (name) => {
    const p = path.join(repo, '.claude', 'worktrees', name);
    sh(repo, 'worktree', 'add', '-q', '-b', name, p);
    return p;
  };
  return { repo, clean: wt('clean'), dirty: wt('dirty'), ahead: wt('ahead'), gone: wt('gone') };
}

test('only clean, pushed worktrees are offered; gone ones are pruned', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.dirty, 'b.txt'), 'x');
  fs.writeFileSync(path.join(f.ahead, 'c.txt'), 'y');
  sh(f.ahead, 'add', '.');
  sh(f.ahead, 'commit', '-qm', 'local only');
  fs.rmSync(f.gone, { recursive: true, force: true });

  const sessions = [{ cwd: f.repo, title: 'main', sessionId: 's0', profileId: 'ai' }, { cwd: f.clean, title: 'c', sessionId: 's1', profileId: 'ai' }];
  const result = await scan(sessions);
  const by = Object.fromEntries(result.items.map((i) => [path.basename(i.path), i]));
  assert.equal(by.clean.action, 'remove');
  assert.equal(by.clean.chats.length, 1);
  assert.equal(by.dirty.action, 'keep');
  assert.match(by.dirty.reasons.join(), /uncommitted/);
  assert.equal(by.ahead.action, 'keep');
  assert.match(by.ahead.reasons.join(), /not on any remote/);
  assert.equal(by.gone.action, 'prune');

  const done = await remove([by.clean, by.gone, by.ahead], { deleteBranches: true });
  assert.equal(fs.existsSync(f.clean), false, 'clean worktree removed');
  assert.ok(fs.existsSync(f.ahead), 'worktree with unpushed commits kept even when asked');
  assert.equal(done.find((d) => d.path === f.ahead).ok, false);
  assert.ok(!sh(f.repo, 'worktree', 'list').includes('/gone'), 'gone worktree pruned');
});

test('force removes a dirty or unpushed worktree the user picked, but never a running one', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.dirty, 'b.txt'), 'x');
  fs.writeFileSync(path.join(f.ahead, 'c.txt'), 'y');
  sh(f.ahead, 'add', '.');
  sh(f.ahead, 'commit', '-qm', 'local only');
  const result = await scan([{ cwd: f.repo, title: 'main', sessionId: 's0', profileId: 'ai' }], { running: new Set([f.clean]) });
  const by = Object.fromEntries(result.items.map((i) => [path.basename(i.path), i]));
  assert.equal(by.dirty.blocked, false);
  assert.equal(by.clean.blocked, true, 'a running chat blocks it');

  const done = await remove(
    [by.dirty, by.ahead, by.clean].map((i) => ({ repo: i.repo, path: i.path, branch: i.branch, force: true })),
    { deleteBranches: true, running: new Set([f.clean]) },
  );
  assert.equal(fs.existsSync(f.dirty), false, 'dirty worktree removed');
  assert.equal(fs.existsSync(f.ahead), false, 'unpushed worktree removed');
  assert.ok(fs.existsSync(f.clean), 'running one kept');
  assert.equal(done.find((d) => d.path === f.ahead).branchDeleted, false, 'unmerged branch kept so its commit survives');
  assert.ok(sh(f.repo, 'branch', '--list', path.basename(f.ahead)).trim(), 'branch with the unpushed commit still exists');
});

test('remove skips a worktree a running chat uses', async () => {
  const f = fixture();
  const done = await remove([{ repo: f.repo, path: f.clean }], { running: new Set([f.clean]) });
  assert.equal(done[0].ok, false);
  assert.match(done[0].error, /running chat/);
  assert.ok(fs.existsSync(f.clean), 'folder kept');
});

test('porcelain parsing reads branch and detached state', () => {
  const [main, wt] = parsePorcelain('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/w\nHEAD def\ndetached\n');
  assert.equal(main.branch, 'main');
  assert.equal(wt.detached, true);
});
