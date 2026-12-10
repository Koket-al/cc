'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { APP_NAME } = require('../core/defaults');

/**
 * Manage the single main BrowserWindow with strict security settings.
 * Closing the window destroys the renderer cleanly while leaving the app
 * alive in the system tray.
 */
function createWindowManager({
  BrowserWindow,
  preloadPath,
  indexHtmlPath,
  iconPath,
  coordinator,
  logger
}) {
  let win = null;
  const expectedUrl = pathToFileURL(indexHtmlPath).toString();

  function sendState(snapshot) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('cc:state-changed', snapshot);
    }
  }

  function sendNotice(notice) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('cc:notice', notice);
    }
  }

  function openOrFocus() {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return win;
    }

    win = new BrowserWindow({
      width: 470,
      height: 680,
      minWidth: 420,
      minHeight: 540,
      title: APP_NAME,
      icon: iconPath,
      backgroundColor: '#0e1116',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false
      }
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl !== expectedUrl) {
        logger?.warn('Blocked unexpected navigation attempt', { targetUrl });
        event.preventDefault();
      }
    });

    win.once('ready-to-show', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        coordinator.setWindowVisible(true);
        sendState(coordinator.getSnapshot());
      }
    });

    win.on('show', () => {
      coordinator.setWindowVisible(true);
    });

    win.on('hide', () => {
      coordinator.setWindowVisible(false);
    });

    win.on('closed', () => {
      coordinator.setWindowVisible(false);
      win = null;
    });

    win.loadFile(path.resolve(indexHtmlPath)).catch((err) => {
      logger?.error('Failed to load renderer HTML', { error: err.message });
    });

    return win;
  }

  function destroy() {
    if (win && !win.isDestroyed()) {
      win.destroy();
      win = null;
    }
  }

  return {
    openOrFocus,
    destroy,
    sendState,
    sendNotice,
    getWindow: () => win
  };
}

module.exports = {
  createWindowManager
};

