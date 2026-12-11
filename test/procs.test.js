'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.CCD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-procs-'));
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
