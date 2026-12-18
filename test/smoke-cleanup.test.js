'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const load = () => import('../tools/smoke-cleanup.mjs');
const DEAD = 2 ** 22 + 12345; // above any real pid limit on macOS/Linux

test('a run is removed from every config folder, and nothing else', async () => {
  const { removeRun, projectDirOf, runConfigDirs, WORK_PREFIX } = await load();
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ccd-test-'));
  try {
    const other = path.join(root, 'claude-other');
    const data = path.join(root, 'data');
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([{ id: 'x', configDir: other }, { id: 'y', configDir: 'relative' }]));
    const dirs = runConfigDirs(data);
    assert.ok(dirs.includes(other) && !dirs.includes('relative'));
    const work = path.join(root, WORK_PREFIX + 'abc123');
    fs.mkdirSync(work);
    const mine = projectDirOf(work, other);
    const sibling = projectDirOf(path.join(root, 'keep-me'), other);
    fs.mkdirSync(path.join(mine, 'memory'), { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    removeRun(work, [other]);
    assert.ok(!fs.existsSync(mine) && !fs.existsSync(work));
    assert.ok(fs.existsSync(sibling));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale runs are found in other config folders, only when the owner is dead', async () => {
  const { staleRuns, projectDirOf, WORK_PREFIX } = await load();
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ccd-test-'));
  try {
    const cfg = path.join(tmp, 'cfg');
    const dead = path.join(tmp, WORK_PREFIX + 'dead11');
    const live = path.join(tmp, WORK_PREFIX + 'live22');
    for (const [w, pid] of [[dead, DEAD], [live, process.pid]]) {
      fs.mkdirSync(w);
      fs.writeFileSync(path.join(w, '.ccd-smoke-owner'), String(pid));
      fs.mkdirSync(path.join(projectDirOf(w, cfg), 'memory'), { recursive: true });
    }
    fs.mkdirSync(path.join(cfg, 'projects', 'unrelated'), { recursive: true });
    assert.deepEqual(staleRuns([cfg], tmp), [dead]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stale data folders are swept by marker pid, or by age without a marker', async () => {
  const { sweepDataDirs, DATA_PREFIX } = await load();
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ccd-test-'));
  try {
    const mk = (name, pid) => {
      const d = path.join(tmp, DATA_PREFIX + name);
      fs.mkdirSync(d);
      if (pid) fs.writeFileSync(path.join(d, '.ccd-smoke-owner'), String(pid));
      return d;
    };
    const dead = mk('dead11', DEAD);
    const live = mk('live22', process.pid);
    const fresh = mk('fresh3');
    const old = mk('old444');
    const other = path.join(tmp, 'not-smoke');
    fs.mkdirSync(other);
    const longAgo = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(old, longAgo, longAgo);
    fs.utimesSync(other, longAgo, longAgo);
    assert.equal(sweepDataDirs(tmp), 2);
    assert.ok(!fs.existsSync(dead) && !fs.existsSync(old));
    assert.ok(fs.existsSync(live) && fs.existsSync(fresh) && fs.existsSync(other));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
