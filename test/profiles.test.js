'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseEnvFile, TYPES } = require('../src/main/profiles');

test('env import maps any vendor prefix by suffix', () => {
  const { fields } = parseEnvFile(`
export ACME_BASE_URL="https://gw.example.com/anthropic"
ACME_MODEL=main-model
ACME_OPUS_MODEL=big
ACME_HAIKU_MODEL='small'  # comment
AWS_REGION=us-east-1
`);
  assert.deepEqual(fields, {
    baseUrl: 'https://gw.example.com/anthropic',
    model: 'main-model',
    opusModel: 'big',
    haikuModel: 'small',
    region: 'us-east-1',
  });
});

test('env import never returns a token value', () => {
  const { fields } = parseEnvFile('ACME_TOKEN=secret\nACME_API_KEY=sk-123\nACME_BASE_URL=https://x');
  assert.ok(!JSON.stringify(fields).includes('secret'));
  assert.ok(!JSON.stringify(fields).includes('sk-123'));
});

test('every provider type has a label', () => {
  for (const t of ['claude-ai', 'api-key', 'bedrock', 'vertex', 'gateway']) assert.ok(TYPES[t]?.label);
});
