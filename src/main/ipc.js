'use strict';

const { pathToFileURL } = require('node:url');
const { DEFAULT_SETTINGS } = require('../core/defaults');

const ALLOWED_SETTING_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

/**
 * Pick only allowlisted setting keys from an IPC payload.
 * @param {unknown} raw
 */
function sanitizeSettingsPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Invalid settings payload');
  }
  const patch = {};
  for (const [key, value] of Object.entries(raw)) {
    if (ALLOWED_SETTING_KEYS.has(key)) {
      patch[key] = value;
    }
  }
  return patch;
}

/**
 * Register validated IPC handlers for the renderer.
 * Every handler verifies `event.senderFrame` matches the trusted local HTML frame.
 */
function registerIpcHandlers({ ipcMain, coordinator, getWindow, indexHtmlPath, onSettingsUpdated, logger }) {
  const expectedUrl = pathToFileURL(indexHtmlPath).toString();

  function assertTrustedSender(event) {
    const win = getWindow();
    const frame = event.senderFrame;
    if (!win || win.isDestroyed() || !frame) {
      throw new Error('Untrusted IPC sender: missing window or frame');
    }
    if (frame !== win.webContents.mainFrame) {
      throw new Error('Untrusted IPC sender: frame mismatch');
    }
    if (frame.url !== expectedUrl) {
      throw new Error(`Untrusted IPC sender URL: ${frame.url}`);
    }
  }

  function handleTrusted(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event);
      return handler(...args);
    });
  }

  handleTrusted('cc:get-snapshot', () => coordinator.getSnapshot());
  handleTrusted('cc:finish-and-sleep', () => coordinator.finishAndSleep());
  handleTrusted('cc:stop-listening', () => coordinator.stopListening());
  handleTrusted('cc:update-settings', (rawPatch) => {
    const patch = sanitizeSettingsPatch(rawPatch);
    const updated = coordinator.updateSettings(patch);
    if (typeof onSettingsUpdated === 'function') {
      onSettingsUpdated(updated);
    }
    return coordinator.getSnapshot();
  });

  logger?.debug('Registered hardened IPC handlers');
}

module.exports = {
  sanitizeSettingsPatch,
  registerIpcHandlers
};

