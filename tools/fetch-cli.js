#!/usr/bin/env node
'use strict';
/*
 * Put the Claude Code binary for another platform into node_modules, so the
 * app can be packaged for it from this machine. npm installs only the binary
 * for the machine it runs on; electron-builder then ships whatever is there.
 *
 *   node tools/fetch-cli.js win32-x64      (also: win32-arm64, darwin-x64, …)
 *
 * The package comes from the npm registry at the exact version of the SDK
 * installed here, through `npm pack`, so npm's own registry settings apply.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const target = process.argv[2];
if (!/^(win32|darwin|linux)-(x64|arm64)(-musl)?$/.test(target || '')) {
  console.error('usage: node tools/fetch-cli.js <platform-arch>, e.g. win32-x64');
  process.exit(2);
}

const root = path.join(__dirname, '..');
const sdk = require(path.join(root, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'));
const name = `@anthropic-ai/claude-agent-sdk-${target}`;
const wanted = sdk.optionalDependencies?.[name];
if (!wanted) {
  console.error(`The installed SDK (${sdk.version}) has no binary package for ${target}.`);
  process.exit(1);
}

const dest = path.join(root, 'node_modules', name);
try {
  if (require(path.join(dest, 'package.json')).version === wanted) {
    console.log(`${name}@${wanted} already present`);
    process.exit(0);
  }
} catch {
  /* not there yet */
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-cli-'));
try {
  console.log(`fetching ${name}@${wanted} …`);
  const tgz = execFileSync(npm, ['pack', `${name}@${wanted}`, '--silent', '--pack-destination', work], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  }).trim().split(/\r?\n/).pop();
  execFileSync('tar', ['-xzf', path.join(work, tgz), '-C', work]);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(path.join(work, 'package'), dest, { recursive: true });
  const exe = path.join(dest, target.startsWith('win32') ? 'claude.exe' : 'claude');
  if (!fs.existsSync(exe)) throw new Error(`no binary in ${name}`);
  if (!target.startsWith('win32')) fs.chmodSync(exe, 0o755);
  console.log(`installed ${path.relative(root, exe)} (${Math.round(fs.statSync(exe).size / 1e6)} MB)`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
