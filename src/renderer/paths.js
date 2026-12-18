'use strict';
/*
 * Paths and shortcut labels that read right on macOS and Windows.
 *
 * No DOM, so it is testable under node: the renderer loads it as a script and
 * the tests require it directly, the same way steps.js works.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Paths = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /* Paths come with / on macOS and \ on Windows; split on either. */
  const pathParts = (p) => String(p || '').split(/[\\/]/).filter(Boolean);
  const baseName = (p) => pathParts(p).pop() || '';
  const WORKTREE_DIR = /[\\/]\.claude[\\/]worktrees[\\/]/;

  /** Worktrees live under <project>/.claude/worktrees/<name>; group them with their project. */
  function projectRootOf(cwd) {
    if (!cwd) return null;
    const i = cwd.search(WORKTREE_DIR);
    return i > -1 ? cwd.slice(0, i) : cwd;
  }

  function worktreeNameOf(cwd) {
    if (!cwd) return null;
    const m = WORKTREE_DIR.exec(cwd);
    return m ? cwd.slice(m.index + m[0].length) : null;
  }

  /** Windows paths (drive letter or UNC) ignore case and treat `/` like `\`; POSIX does neither. */
  const isWin = (p) => /^[A-Za-z]:/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
  const winForm = (p) => p.toLowerCase().replace(/\//g, '\\');

  /** `~` for the home folder at the start of a path, only for the home folder itself or a child of it. */
  function tildeOf(p, home) {
    if (!p || !home) return p || '';
    const win = isWin(p) && isWin(home);
    const head = p.slice(0, home.length);
    if (win ? winForm(head) !== winForm(home) : head !== home) return p;
    const next = p.charAt(home.length);
    // Never a sibling that shares the prefix (/Users/mailer).
    return next === '' || next === '/' || next === '\\' ? '~' + p.slice(home.length) : p;
  }

  /**
   * One key per folder, for grouping and comparing. Drive-letter and UNC paths
   * are lowercased with `/` turned into `\`; every path drops a trailing
   * separator except at the root (`c:\`, `\\server\share`, `/`).
   */
  function folderKey(p) {
    let s = String(p || '');
    const win = isWin(s);
    if (win) s = winForm(s);
    let rootLen = 1;
    if (win) {
      const unc = /^\\\\[^\\]+\\[^\\]+/.exec(s);
      rootLen = unc ? unc[0].length : 3;
      if (/^[a-z]:$/.test(s)) return s + '\\';
    }
    while (s.length > rootLen && /[\\/]$/.test(s)) s = s.slice(0, -1);
    return s;
  }

  /** Last two path segments, in the path's own separator. */
  function shortPathOf(shown) {
    const parts = pathParts(shown);
    if (parts.length <= 2) return shown;
    const sep = shown.includes('\\') && !shown.includes('/') ? '\\' : '/';
    return `…${sep}${parts.slice(-2).join(sep)}`;
  }

  const isMac = (platform) => /Mac/i.test(platform || '');

  /** Shortcut labels are written the macOS way (⌘N, ⌥⌘[); elsewhere they read Ctrl+N, Ctrl+Alt+[. */
  function keyLabel(text, mac) {
    if (mac || !text) return text || '';
    return String(text)
      .replace(/⌥-click/g, 'Alt-click')
      .replace(/[⌥⇧⌘]+(\S)/g, (all, key) => {
        const mods = all.slice(0, -key.length);
        const names = [];
        if (mods.includes('⌘')) names.push('Ctrl');
        if (mods.includes('⌥')) names.push('Alt');
        if (mods.includes('⇧')) names.push('Shift');
        return `${names.join('+')}+${key}`;
      });
  }

  return { pathParts, baseName, projectRootOf, worktreeNameOf, tildeOf, folderKey, shortPathOf, isMac, keyLabel };
});
