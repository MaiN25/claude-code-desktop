'use strict';

/*
 * Finding the Claude Code binary to spawn.
 *
 * The SDK resolves its own native binary relative to sdk.mjs. Inside a
 * packaged app that lands in app.asar — and the SDK's existence check passes,
 * because Electron's fs shim happily reads archive members — but no path
 * through an archive can be executed, so starting a session died with
 * `spawn ENOTDIR` and no indication of which path was at fault. The binary is
 * 393MB, so electron-builder leaves a real copy in app.asar.unpacked; this
 * module hands the SDK that copy instead.
 *
 * Nothing here is macOS-only: the same trap exists wherever the app is
 * packaged with an archive.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ARCHIVE = `${path.sep}app.asar${path.sep}`;
const UNPACKED = `${path.sep}app.asar.unpacked${path.sep}`;

/** Packages that may carry the binary, most specific first, as the SDK tries them. */
function candidateSpecs(platform = process.platform, arch = process.arch) {
  const exe = platform === 'win32' ? '.exe' : '';
  const names = platform === 'android'
    ? [`linux-${arch}-android`]
    : platform === 'linux'
      ? [`linux-${arch}`, `linux-${arch}-musl`]
      : [`${platform}-${arch}`];
  return names.map((name) => `@anthropic-ai/claude-agent-sdk-${name}/claude${exe}`);
}

/** The executable copy beside a packaged archive. Unpackaged paths pass through. */
const unpackedTwin = (file) => (file.includes(ARCHIVE) ? file.replace(ARCHIVE, UNPACKED) : file);

const insideArchive = (file) => file.includes(ARCHIVE);

const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * The binary to hand the SDK, or null to let the SDK resolve it itself and
 * report its own error.
 */
function claudeBinary({
  specs = candidateSpecs(),
  resolve = null,
  exists = isFile,
} = {}) {
  let resolver = resolve;
  if (!resolver) {
    let sdkEntry;
    try {
      sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk');
    } catch {
      return null;
    }
    // Resolve from the SDK's own location: the binary is nested in the SDK's
    // node_modules, not hoisted beside ours.
    resolver = createRequire(sdkEntry).resolve;
  }

  for (const spec of specs) {
    let resolved;
    try {
      resolved = resolver(spec);
    } catch {
      continue;
    }
    const real = unpackedTwin(resolved);
    if (!insideArchive(real) && exists(real)) return real;
  }
  return null;
}

module.exports = { claudeBinary, candidateSpecs, unpackedTwin };
