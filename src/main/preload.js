'use strict';
/** The only bridge between renderer and main: a small, explicit API surface. */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel) => (payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('api', {
  bootstrap: invoke('app:bootstrap'),
  setPrefs: invoke('prefs:set'),

  listSessions: invoke('sessions:list'),
  desktopGroups: invoke('desktop:groups'),
  getTranscript: invoke('sessions:transcript'),
  getSessionTree: invoke('sessions:tree'),
  getToolCount: invoke('sessions:tool-count'),
  getSubagentIndex: invoke('sessions:subagents'),
  getSubagentTranscript: invoke('sessions:subagent-transcript'),
  renameSession: invoke('sessions:rename'),
  deleteSession: invoke('sessions:delete'),
  archiveSession: invoke('sessions:archive'),

  startConversation: invoke('conv:start'),
  sendMessage: invoke('conv:send'),
  respondToPermission: invoke('conv:permission'),
  respondToSubChat: invoke('conv:sub-chat'),
  respondToElicitation: invoke('conv:elicitation'),
  decideHeldPeer: invoke('conv:peer-hold'),
  setShortcutRecording: invoke('shortcuts:recording'),
  interrupt: invoke('conv:interrupt'),
  setPermissionMode: invoke('conv:permission-mode'),
  setModel: invoke('conv:model'),
  listModels: invoke('conv:models'),
  disposeConversation: invoke('conv:dispose'),
  getContextUsage: invoke('conv:context-usage'),
  getAccount: invoke('conv:account'),
  getPlanUsage: invoke('conv:usage'),
  getMcpStatus: invoke('conv:mcp-status'),
  toggleMcp: invoke('conv:mcp-toggle'),
  reconnectMcp: invoke('conv:mcp-reconnect'),
  mcpAuthenticate: invoke('conv:mcp-auth'),
  getCommands: invoke('conv:commands'),
  setMcpAlwaysAsk: invoke('conv:mcp-always-ask'),
  getAgentsAndSkills: invoke('conv:agents-skills'),
  reloadSkills: invoke('conv:reload-skills'),
  getOutputStyles: invoke('conv:output-styles'),
  setOutputStyle: invoke('conv:output-style'),
  setBadge: invoke('app:badge'),
  locateMessage: invoke('sessions:locate'),
  forkSession: invoke('sessions:fork'),
  rewindFiles: invoke('conv:rewind-files'),
  listCompressed: invoke('archive:list'),
  compressChats: invoke('archive:compress'),
  restoreChat: invoke('archive:restore'),
  scanWorktrees: invoke('worktrees:scan'),
  removeWorktrees: invoke('worktrees:remove'),
  focusWindow: invoke('app:focus'),
  listProviders: invoke('providers:list'),
  saveProvider: invoke('providers:save'),
  deleteProvider: invoke('providers:delete'),
  importProviderEnv: invoke('providers:import-env'),
  providerSignIn: invoke('providers:sign-in'),
  syncProviderSetup: invoke('providers:sync'),
  summarizeChat: invoke('subagent:summarize'),
  reviewDiff: invoke('subagent:review'),
  reviewPrepare: invoke('review:prepare'),
  reviewRun: invoke('review:run'),
  searchChats: invoke('sessions:search'),
  rankSearch: invoke('subagent:rank'),
  topicCheck: invoke('subagent:topic'),
  cancelQueued: invoke('conv:cancel-queued'),
  stopTask: invoke('conv:stop-task'),
  configTargets: invoke('config:targets'),
  configServers: invoke('config:servers'),
  configCheckServers: invoke('config:check-servers'),
  configAddServer: invoke('config:add-server'),
  configRemoveServer: invoke('config:remove-server'),
  configPlugins: invoke('config:plugins'),
  configAvailablePlugins: invoke('config:available-plugins'),
  configInstallPlugin: invoke('config:install-plugin'),
  configUninstallPlugin: invoke('config:uninstall-plugin'),
  configPluginEnabled: invoke('config:plugin-enabled'),
  configAddMarketplace: invoke('config:add-marketplace'),
  configRemoveMarketplace: invoke('config:remove-marketplace'),
  permissionsList: invoke('permissions:list'),
  permissionsChange: invoke('permissions:change'),
  claudeSettingsList: invoke('claude-settings:list'),
  claudeSettingsSet: invoke('claude-settings:set'),
  claudeSettingsChoices: invoke('claude-settings:choices'),
  spendHistory: invoke('spend:history'),
  chatCost: invoke('spend:chat'),

  /** Per-pass progress of a running /multireview. */
  onReviewProgress(handler) {
    const listener = (_e, p) => handler(p);
    ipcRenderer.on('review:progress', listener);
    return () => ipcRenderer.removeListener('review:progress', listener);
  },

  /** Cost of background sub-agent work, for the spend panel. */
  onSpend(handler) {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('spend', listener);
    return () => ipcRenderer.removeListener('spend', listener);
  },
  compact: invoke('conv:compact'),
  envInfo: invoke('env:info'),
  keepAwake: invoke('power:keep-awake'),

  pickFolder: invoke('dialog:pick-folder'),
  pickFiles: invoke('dialog:pick-files'),
  imageInfo: invoke('attach:image-info'),
  saveImage: invoke('attach:save-image'),
  /** The real path of a dropped File; '' when it has none (dragged from a browser). */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  reveal: invoke('shell:reveal'),

  /** Streamed conversation events. Returns an unsubscribe function. */
  onConversationEvent(handler) {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('conv:event', listener);
    return () => ipcRenderer.removeListener('conv:event', listener);
  },

  /** Fires when chat history changes on disk, from anywhere. */
  onSessionsChanged(handler) {
    const listener = () => handler();
    ipcRenderer.on('sessions:changed', listener);
    return () => ipcRenderer.removeListener('sessions:changed', listener);
  },

  /** Menu commands, one per shortcut command (test/shortcuts.test.js checks the list). */
  onMenuCommand(handler) {
    const channels = [
      'menu:new-chat',
      'menu:pick-folder',
      'menu:interrupt',
      'menu:toggle-sidebar',
      'menu:toggle-panel',
      'menu:toggle-theme',
      'menu:follow-system-theme',
      'menu:review-stale',
      'menu:show-archived',
      'menu:mode-recent',
      'menu:mode-project',
      'menu:mode-group',
      'menu:providers',
      'menu:sync-setup',
      'menu:manage-config',
      'menu:permissions',
      'menu:claude-settings',
      'menu:compress-archived',
      'menu:worktrees',
      'menu:collapse-sidebar',
      'menu:expand-groups',
      'menu:collapse-steps',
      'menu:expand-steps',
      'menu:compact',
      'menu:focus-input',
      'menu:search-chats',
      'menu:shortcuts',
    ];
    const listeners = channels.map((channel) => {
      const listener = () => handler(channel.replace('menu:', ''));
      ipcRenderer.on(channel, listener);
      return [channel, listener];
    });
    return () => listeners.forEach(([channel, listener]) => ipcRenderer.removeListener(channel, listener));
  },
});
