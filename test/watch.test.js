'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { debounce, watchedDirs } = require('../src/main/watch');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('a burst of events collapses into one call', async () => {
  let calls = 0;
  const fire = debounce(() => { calls += 1; }, 20);
  for (let i = 0; i < 50; i += 1) fire();
  assert.equal(calls, 0, 'nothing fires during the burst');
  await tick(60);
  assert.equal(calls, 1);
});

test('the call carries the last arguments, not the first', async () => {
  const seen = [];
  const fire = debounce((x) => seen.push(x), 15);
  fire('first');
  fire('middle');
  fire('last');
  await tick(50);
  assert.deepEqual(seen, ['last']);
});

test('separated events each fire', async () => {
  let calls = 0;
  const fire = debounce(() => { calls += 1; }, 10);
  fire();
  await tick(40);
  fire();
  await tick(40);
  assert.equal(calls, 2);
});

test('cancel stops a pending call', async () => {
  let calls = 0;
  const fire = debounce(() => { calls += 1; }, 20);
  fire();
  assert.equal(fire.pending(), true);
  fire.cancel();
  assert.equal(fire.pending(), false);
  await tick(50);
  assert.equal(calls, 0, 'a cancelled watcher must not fire after shutdown');
});

test('a burst made only of ignored files does not fire', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const { watchSessions } = require('../src/main/watch');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-watch-test-')));
  const own = path.join(dir, 'own.jsonl');
  const other = path.join(dir, 'other.jsonl');
  const calls = [];
  const stop = watchSessions((names) => calls.push(names), {
    dirs: [dir],
    debounceMs: 40,
    ignore: (name) => name.endsWith('own.jsonl'),
    log: { error() {} },
  });
  try {
    await tick(50);
    fs.writeFileSync(own, 'x');
    await tick(200);
    assert.equal(calls.length, 0, 'own transcript writes are ignored');
    fs.writeFileSync(other, 'y');
    await tick(200);
    assert.equal(calls.length, 1, 'a write elsewhere still fires');
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only directories that exist are watched', () => {
  const dirs = watchedDirs();
  assert.ok(Array.isArray(dirs));
  for (const dir of dirs) {
    assert.ok(fs.statSync(dir).isDirectory(), `${dir} should exist`);
  }
});
