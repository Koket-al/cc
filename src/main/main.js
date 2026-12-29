'use strict';

const path = require('node:path');
const electron = require('electron');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  dialog,
  globalShortcut,
  Notification
} = typeof electron === 'object' && electron !== null ? electron : {};

const { APP_NAME, APP_ID, resolveStatePaths } = require('../core/defaults');
const { createLogger } = require('../core/logger');
const { createSettingsStore } = require('../core/settings');
const { createCoordinator } = require('../core/coordinator');
const { createPlatform } = require('../platform');
const { createMediaService } = require('../services/media');
const { createLidService } = require('../services/lid');
const { createBatteryService } = require('../services/battery');
const { createTemperatureService } = require('../services/temperature');
const { createPowerService } = require('../services/power');
const { createWindowManager } = require('./window');
const { createTrayManager } = require('./tray');
const { registerIpcHandlers } = require('./ipc');
const { createShortcutManager } = require('./shortcuts');

const cliArgs = new Set(process.argv.slice(1));
const isRecoverCli = cliArgs.has('--recover');
const debugLogging = cliArgs.has('--debug') || process.env.CLOSED_CHORD_DEBUG === '1';
// Invariant 12: Dry-run is the default unless --live is explicitly passed
const dryRun = cliArgs.has('--dry-run') || (!cliArgs.has('--live') && process.env.CLOSED_CHORD_LIVE !== '1');
const startHidden = cliArgs.has('--hidden');

function getLayerModeArg() {
  for (const arg of process.argv.slice(1)) {
    if (arg.startsWith('--layer-mode=')) {
      const mode = arg.slice('--layer-mode='.length);
      if (mode === 'both' || mode === 'settings-only' || mode === 'inhibitor-only') {
        return mode;
      }
    }
  }
  return 'both';
}

function getFailsafeArgMs() {
  for (const arg of process.argv.slice(1)) {
    if (arg.startsWith('--failsafe-sec=')) {
      const sec = Number.parseInt(arg.slice('--failsafe-sec='.length), 10);
      if (Number.isFinite(sec) && sec > 0) return sec * 1000;
    }
  }
  return 0;
}

async function runCliRecovery() {
  const statePaths = resolveStatePaths();
  const logger = createLogger({
    level: 'info',
    logsDir: statePaths.logsDir,
    writeToFile: !dryRun,
    echoToConsole: true
  });
  const platform = createPlatform({ dryRun, logger, statePaths });
  if (!platform.recovery.hasPendingRecovery()) {
    console.log(`Closed Chord recovery: clean (no ${statePaths.originalSettingsFile} present).`);
    return 0;
  }
  const res = await platform.recovery.restoreAndVerify({
    dryRun,
    handleClosedLidOnRecovery: !dryRun
  });
  if (!res.ok) {
    console.error('Closed Chord recovery FAILED:', res.error);
    return 1;
  }
  console.log('Closed Chord recovery succeeded:', JSON.stringify(res.restoredKeys));
  return 0;
}

if (isRecoverCli) {
  runCliRecovery()
    .then((code) => {
      if (app && typeof app.exit === 'function') {
        app.exit(code);
      } else {
        process.exit(code);
      }
    })
    .catch((err) => {
      console.error(err);
      if (app && typeof app.exit === 'function') {
        app.exit(1);
      } else {
        process.exit(1);
      }
    });
} else if (!app) {
  console.error(
    'Closed Chord cannot initialize Electron GUI because ELECTRON_RUN_AS_NODE is set. Launch with `env -u ELECTRON_RUN_AS_NODE` or `npm run dev`.'
  );
  process.exit(1);
} else {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    startApplication().catch((err) => {
      console.error('Fatal startup error:', err);
      app.exit(1);
    });
  }
}

async function startApplication() {
  app.setName(APP_NAME);
  app.setAppUserModelId(APP_ID);
  if (typeof app.setDesktopName === 'function') {
    app.setDesktopName(`${APP_ID}.desktop`);
  }
  if (!app.commandLine.hasSwitch('class')) {
    app.commandLine.appendSwitch('class', APP_ID);
  }
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('renderer-process-limit', '1');
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=64');

  const statePaths = resolveStatePaths();
  const logger = createLogger({
    level: debugLogging ? 'debug' : 'info',
    logsDir: statePaths.logsDir,
    writeToFile: true,
    echoToConsole: process.env.CLOSED_CHORD_CONSOLE_LOG === '1'
  });

  logger.info('Starting Closed Chord', {
    version: app.getVersion(),
    dryRun,
    pid: process.pid,
    electron: process.versions.electron,
    node: process.versions.node
  });

  const configPath = path.join(app.getPath('userData'), 'settings.json');
  const settingsStore = createSettingsStore({ configPath, logger });
  settingsStore.load();

  const platform = createPlatform({ dryRun, logger, statePaths });
  const mediaService = createMediaService({
    mpris: platform.mpris,
    getIgnoredPlayers: () => settingsStore.get().ignoredPlayers,
    logger
  });
  const lidService = createLidService({
    upower: platform.upower,
    logind: platform.logind,
    logger
  });
  const batteryService = createBatteryService({
    upower: platform.upower,
    getSettings: () => settingsStore.get(),
    logger
  });
  const temperatureService = createTemperatureService({
    hwmon: platform.hwmon,
    getSettings: () => settingsStore.get(),
    isLidClosed: () => lidService.getState().lidIsClosed,
    logger
  });

  let windowManager = null;
  let trayManager = null;
  let shortcutManager = null;
  let quitting = false;

  function showDesktopNotification({ title, body, urgency }) {
    if (windowManager) {
      windowManager.sendNotice({ title, body, urgency, timestamp: Date.now() });
    }
    try {
      if (Notification.isSupported()) {
        const note = new Notification({
          title,
          body,
          urgency: urgency === 'critical' ? 'critical' : 'normal',
          silent: urgency !== 'critical'
        });
        note.show();
      }
    } catch (err) {
      logger.debug('Desktop notification error', { error: err.message });
    }
  }

  const powerService = createPowerService({
    platform,
    mediaService,
    logger,
    onNotification: showDesktopNotification
  });

  const coordinator = createCoordinator({
    platform,
    settingsStore,
    mediaService,
    lidService,
    batteryService,
    temperatureService,
    powerService,
    logger,
    onNotification: showDesktopNotification,
    layerMode: getLayerModeArg(),
    failsafeMs: getFailsafeArgMs()
  });

  const iconsDir = path.resolve(__dirname, '..', '..', 'assets', 'icons');
  const preloadPath = path.resolve(__dirname, '..', 'preload', 'preload.js');
  const indexHtmlPath = path.resolve(__dirname, '..', 'renderer', 'index.html');

  async function confirmFinishAndSleep() {
    const snap = coordinator.getSnapshot();
    if (snap.lid?.lidIsClosed) {
      await coordinator.finishAndSleep();
      return;
    }
    const isShutdown = snap.lidClosedPauseAction !== 'suspend';
    const parentWin = windowManager?.getWindow();
    const res = await dialog.showMessageBox(parentWin || undefined, {
      type: 'question',
      buttons: [isShutdown ? 'Finish & Shut Down' : 'Finish & Sleep', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: `${APP_NAME} — ${isShutdown ? 'Confirm Shut Down' : 'Confirm Sleep'}`,
      message: isShutdown
        ? 'Stop music, restore lid settings, lock the screen, and shut down the laptop?'
        : 'Stop music, restore lid settings, lock the screen, and put the laptop to sleep?'
    });
    if (res.response === 0) {
      await coordinator.finishAndSleep();
    }
  }

  async function gracefulQuit(reason = 'quit') {
    if (quitting) return;
    quitting = true;
    logger.info('Shutting down Closed Chord', { reason });
    shortcutManager?.unregister();
    try {
      await coordinator.shutdown();
    } catch (err) {
      logger.error('Error during coordinator shutdown', { error: err.message });
    }
    trayManager?.destroy();
    windowManager?.destroy();
    app.exit(0);
  }

  await app.whenReady();

  windowManager = createWindowManager({
    BrowserWindow,
    preloadPath,
    indexHtmlPath,
    iconPath: path.join(iconsDir, 'closed-chord.png'),
    coordinator,
    logger
  });

  shortcutManager = createShortcutManager({
    globalShortcut,
    onTrigger: () => {
      confirmFinishAndSleep().catch((err) => {
        logger.error('Shortcut Finish & Sleep failed', { error: err.message });
      });
    },
    logger
  });

  registerIpcHandlers({
    ipcMain,
    coordinator,
    getWindow: () => windowManager.getWindow(),
    indexHtmlPath,
    onSettingsUpdated: (updated) => {
      const res = shortcutManager.sync(updated.globalShortcut);
      if (!res.ok) {
        showDesktopNotification({
          title: 'Global shortcut warning',
          body: res.error,
          urgency: 'normal'
        });
      }
    },
    logger
  });

  trayManager = createTrayManager({
    Tray,
    Menu,
    nativeImage,
    iconsDir,
    coordinator,
    onOpenWindow: () => windowManager.openOrFocus(),
    onConfirmFinishAndSleep: confirmFinishAndSleep,
    onQuit: () => gracefulQuit('tray-quit'),
    logger
  });

  coordinator.on('state', (snapshot) => {
    const lidClosed = Boolean(snapshot.lid?.lidIsClosed);
    if (
      lidClosed &&
      (snapshot.status === 'Arming' || snapshot.status === 'Listening' || snapshot.status === 'Grace')
    ) {
      if (windowManager.getWindow()) {
        logger.info('Destroying main window while lid is closed to save battery and memory');
        windowManager.destroy();
      }
      return;
    }
    if (windowManager.getWindow()) {
      windowManager.sendState(snapshot);
    }
    trayManager.update(snapshot);
  });

  app.on('second-instance', () => {
    logger.info('Second instance detected; focusing existing window');
    windowManager.openOrFocus();
  });

  app.on('window-all-closed', (event) => {
    // Keep app alive in tray when main window is closed
    event.preventDefault();
  });

  app.on('before-quit', (event) => {
    if (!quitting) {
      event.preventDefault();
      gracefulQuit('before-quit').catch(() => app.exit(1));
    }
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      gracefulQuit(sig).catch(() => app.exit(1));
    });
  }

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception in main process', { error: err.stack || err.message });
    powerService
      .emergencyCleanup({ handleClosedLid: !dryRun })
      .finally(() => app.exit(1));
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection in main process', {
      error: reason instanceof Error ? reason.stack : String(reason)
    });
  });

  const initialSnapshot = await coordinator.start();
  trayManager.init(initialSnapshot);
  shortcutManager.sync(initialSnapshot.settings.globalShortcut);

  if (!startHidden) {
    windowManager.openOrFocus();
  }
}

