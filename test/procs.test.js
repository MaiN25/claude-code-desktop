'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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

process.env.CCD_DATA_DIR = tmp('ccd-procs-');
const procs = require('../src/main/procs');

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('killTree stops the leader and the processes it started', async () => {
  const child = procs.spawnTracked({ command: '/bin/sh', args: ['-c', 'sleep 30 & sleep 30'], env: process.env });
  await tick(300);
  const kids = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split('\n').map(Number);
  assert.ok(kids.length >= 1, 'the shell started a background child');
  assert.equal(procs.trackedCount(), 1);
  await procs.killTree(child.pid, 1000);
  await tick(200);
  assert.equal(alive(child.pid), false, 'leader gone');
  for (const pid of kids) assert.equal(alive(pid), false, `grandchild ${pid} gone`);
  assert.equal(procs.trackedCount(), 0);
});

test('the registry records live processes and a sweep stops leftovers', async () => {
  const child = procs.spawnTracked({ command: '/bin/sleep', args: ['30'], env: process.env });
  const file = path.join(process.env.CCD_DATA_DIR, 'children.json');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).some((r) => r.pid === child.pid));
  const stopped = procs.sweepOrphans();
  assert.equal(stopped, 1);
  await tick(300);
  assert.equal(alive(child.pid), false);
});

test('a sweep leaves the chats of another running copy of the app alone, and clears those of a dead one', async () => {
  const platform = require('../src/main/platform');
  const file = path.join(process.env.CCD_DATA_DIR, 'children.json');
  // A second copy of the app: any live process stands in for it, with the
  // chat it owns beside it.
  const otherApp = require('node:child_process').spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  const chat = require('node:child_process').spawn('/bin/sleep', ['31'], { stdio: 'ignore', detached: true });
  const orphan = require('node:child_process').spawn('/bin/sleep', ['32'], { stdio: 'ignore', detached: true });
  const ownerCommand = platform.processCommand(otherApp.pid);
  const deadOwner = require('node:child_process').spawnSync('/bin/sleep', ['0']).pid;
  fs.writeFileSync(file, JSON.stringify([
    { pid: chat.pid, command: platform.processCommand(chat.pid), startedAt: Date.now(), owner: otherApp.pid, ownerCommand },
    { pid: orphan.pid, command: platform.processCommand(orphan.pid), startedAt: Date.now(), owner: deadOwner, ownerCommand: '/bin/sleep 0' },
  ]));
  try {
    const stopped = procs.sweepOrphans();
    assert.equal(stopped, 1, 'only the dead owner\'s chat is stopped');
    await tick(300);
    assert.equal(alive(chat.pid), true, 'the other copy\'s chat is untouched');
    assert.equal(alive(orphan.pid), false, 'the dead copy\'s chat is gone');
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(kept.map((r) => r.pid), [chat.pid], 'its record stays in the file');
  } finally {
    for (const c of [otherApp, chat, orphan]) {
      try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    }
  }
});

test('a record with no owner (an older version of the app) is still swept', async () => {
  const platform = require('../src/main/platform');
  const file = path.join(process.env.CCD_DATA_DIR, 'children.json');
  const old = require('node:child_process').spawn('/bin/sleep', ['33'], { stdio: 'ignore', detached: true });
  fs.writeFileSync(file, JSON.stringify([{ pid: old.pid, command: platform.processCommand(old.pid), startedAt: Date.now() }]));
  assert.equal(procs.sweepOrphans(), 1);
  await tick(300);
  assert.equal(alive(old.pid), false);
});

test('the registry names this app as the owner of each chat it records', () => {
  const child = procs.spawnTracked({ command: '/bin/sleep', args: ['30'], env: process.env });
  const file = path.join(process.env.CCD_DATA_DIR, 'children.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')).find((r) => r.pid === child.pid);
  assert.equal(rec.owner, process.pid);
  assert.ok(rec.ownerCommand && rec.ownerCommand.includes('node'));
  procs.sweepOrphans();
});
