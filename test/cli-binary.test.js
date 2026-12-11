'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { claudeBinary, candidateSpecs, unpackedTwin } = require('../src/main/cli-binary');

const ASAR = '/Applications/Claude Code.app/Contents/Resources/app.asar';
const NESTED = 'node_modules/@anthropic-ai/claude-agent-sdk/node_modules'
  + '/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude';

test('a packaged path maps to the executable copy beside the archive', () => {
  assert.equal(
    unpackedTwin(`${ASAR}/${NESTED}`),
    `${ASAR}.unpacked/${NESTED}`,
  );
});

test('an unpackaged path is left alone', () => {
  const dev = '/Users/me/app/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude';
  assert.equal(unpackedTwin(dev), dev);
});

test('the binary inside the archive is never handed back — it cannot be executed', () => {
  // Only the archive copy exists: spawning it is what produced `spawn ENOTDIR`.
  const found = claudeBinary({
    specs: ['@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'],
    resolve: () => `${ASAR}/${NESTED}`,
    exists: (file) => file.includes('/app.asar/'),
  });
  assert.equal(found, null);
});

test('the unpacked copy is preferred when both are present', () => {
  const found = claudeBinary({
    specs: ['@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'],
    resolve: () => `${ASAR}/${NESTED}`,
    exists: () => true,
  });
  assert.equal(found, `${ASAR}.unpacked/${NESTED}`);
});

test('a musl host falls through to the second candidate', () => {
  const specs = candidateSpecs('linux', 'x64');
  assert.deepEqual(specs, [
    '@anthropic-ai/claude-agent-sdk-linux-x64/claude',
    '@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude',
  ]);
  const found = claudeBinary({
    specs,
    resolve: (spec) => {
      if (!spec.includes('musl')) throw new Error('MODULE_NOT_FOUND');
      return '/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude';
    },
    exists: () => true,
  });
  assert.equal(found, '/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude');
});

test('windows looks for the .exe', () => {
  assert.deepEqual(candidateSpecs('win32', 'x64'),
    ['@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe']);
});

test('on this machine it finds a real, executable file outside any archive', () => {
  const found = claudeBinary();
  assert.ok(found, 'no binary found');
  assert.ok(!found.includes('/app.asar/'), `still inside the archive: ${found}`);
  assert.ok(require('node:fs').statSync(found).isFile());
});
