'use strict';
/**
 * IPC for keeping things tidy and for the file system: the compressed
 * archive, leftover worktrees, folder and file pickers, showing a file in
 * the Finder or Explorer, and a folder's project and git branch.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dialog, shell } = require('electron');
const sessions = require('../sessions');
const archive = require('../archive');
const worktrees = require('../worktrees');
const { handle, oneOf } = require('./common');
const toolStore = require('../tool-store');
const imagePrep = require('../image-prep');
const Paths = require('../../renderer/paths');

function register({ conversations, send, window }) {
  /** True when a chat with this session id is running in this window. */
  const sessionRunning = (sessionId) => [...conversations.values()].some((c) => c.sessionId === sessionId && !c.disposed);

  handle('archive:list', () => ({ ok: true, items: archive.listCompressed() }));

  handle('archive:compress', async ({ items }) => {
    const results = [];
    for (const item of Array.isArray(items) ? items : []) {
      const key = `${item.profileId}:${item.sessionId}`;
      if (sessionRunning(item.sessionId)) {
        results.push({ key, ok: false, error: 'It is open; close it first.' });
        continue;
      }
      try {
        results.push({ key, ok: true, ...(await archive.compressChat(item)) });
      } catch (err) {
        results.push({ key, ok: false, error: err.message });
      }
    }
    send('sessions:changed');
    return { ok: true, results, items: archive.listCompressed() };
  });

  handle('archive:restore', async ({ key }) => {
    const entry = await archive.restoreChat(key);
    send('sessions:changed');
    return { ok: true, entry, items: archive.listCompressed() };
  });

  handle('worktrees:scan', async () => {
    const list = await sessions.listAll({ limit: 300 });
    const running = new Set([...conversations.values()].filter((c) => !c.disposed).map((c) => c.cwd));
    return { ok: true, ...(await worktrees.scan(list, { running })) };
  });

  handle('worktrees:remove', async ({ items, deleteBranches }) => {
    const running = new Set([...conversations.values()].filter((c) => !c.disposed).map((c) => c.cwd));
    return {
      ok: true,
      results: await worktrees.remove(Array.isArray(items) ? items : [], { deleteBranches: Boolean(deleteBranches), running }),
    };
  });

  handle('dialog:pick-folder', async ({ defaultPath }) => {
    const result = await dialog.showOpenDialog(window(), {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : os.homedir(),
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, path: result.filePaths[0] };
  });

  handle('dialog:pick-files', async () => {
    const result = await dialog.showOpenDialog(window(), { properties: ['openFile', 'multiSelections'] });
    if (result.canceled) return { ok: false, canceled: true };
    return { ok: true, paths: result.filePaths };
  });

  // Size and token estimate of an attached image, for its chip's tooltip.
  handle('attach:image-info', ({ path: file }) => {
    const info = typeof file === 'string' && file.length < 4096 ? imagePrep.imageInfo(file) : null;
    return info ? { ok: true, ...info } : { ok: false };
  });

  // A pasted image: the renderer sends its bytes, main keeps it in the cache folder and names the file.
  handle('attach:save-image', ({ bytes, type }) => {
    const mime = oneOf(type, Object.keys(toolStore.IMAGE_EXT));
    if (!mime) return { ok: false, error: 'Only PNG, JPEG, GIF or WebP images can be pasted.' };
    if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) return { ok: false, error: 'No image data.' };
    return { ok: true, path: toolStore.saveImage(toolStore.root(), bytes, mime) };
  });

  // Only a real file or folder, named in full: this opens the system file browser on it.
  handle('shell:reveal', ({ target }) => {
    if (typeof target !== 'string' || !path.isAbsolute(target)) return { ok: false, error: 'Not a full path.' };
    if (!fs.existsSync(target)) return { ok: false, error: `${path.basename(target)} no longer exists.` };
    shell.showItemInFolder(target);
    return { ok: true };
  });

  /** Project name and git branch for the Environment section. */
  handle('env:info', async ({ cwd }) => {
    const dir = typeof cwd === 'string' && cwd ? cwd : os.homedir();
    const projectRoot = Paths.projectRootOf(dir);
    const head = await worktrees.git(['rev-parse', '--abbrev-ref', 'HEAD'], dir, { timeout: 4000 });
    const branch = head.ok ? head.out : null;
    return {
      ok: true,
      cwd: dir,
      projectRoot,
      projectName: path.basename(projectRoot) || projectRoot,
      parentDir: path.dirname(projectRoot),
      worktreeName: Paths.worktreeNameOf(dir),
      branch,
    };
  });
}

module.exports = { register };
