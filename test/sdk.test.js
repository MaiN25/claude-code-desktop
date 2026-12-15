'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { serial } = require('../src/main/sdk');

const later = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

test('a serial queue runs one task at a time, in the order given', async () => {
  const queue = serial();
  const log = [];
  let running = 0;
  const task = (name, ms) => async () => {
    running += 1;
    assert.equal(running, 1, 'never two at once');
    log.push(`start ${name}`);
    await later(ms);
    log.push(`end ${name}`);
    running -= 1;
    return name;
  };
  const results = await Promise.all([queue(task('a', 20)), queue(task('b', 1)), queue(task('c', 5))]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
});

test('a failed task reaches its caller and does not stop the queue', async () => {
  const queue = serial();
  const failed = queue(async () => {
    throw new Error('boom');
  });
  const next = queue(() => 'still runs');
  await assert.rejects(failed, /boom/);
  assert.equal(await next, 'still runs');
});

test('separate queues do not wait for each other', async () => {
  const slow = serial();
  const fast = serial();
  let slowDone = false;
  slow(() => later(30).then(() => (slowDone = true)));
  await fast(() => 'quick');
  assert.equal(slowDone, false);
});
