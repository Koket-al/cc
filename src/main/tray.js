'use strict';

const path = require('node:path');
const { STATES } = require('../core/session');
const { APP_NAME } = require('../core/defaults');
const { sanitizeText } = require('../utils/sanitize');

/**
 * Manage the system tray icon, status badge, and context menu.
 */
function createTrayManager({
  Tray,
  Menu,
  nativeImage,
  iconsDir,
  coordinator,
  onOpenWindow,
  onConfirmFinishAndSleep,
  onQuit,
  logger
}) {
  const icons = {
    idle: nativeImage.createFromPath(path.join(iconsDir, 'tray-idle.png')),
    protected: nativeImage.createFromPath(path.join(iconsDir, 'tray-protected.png')),
    warning: nativeImage.createFromPath(path.join(iconsDir, 'tray-warning.png')),
    error: nativeImage.createFromPath(path.join(iconsDir, 'tray-error.png'))
  };

  let tray = null;
  let currentVariant = 'idle';
  let lastTrayKey = '';

  function pickIconVariant(snap) {
    if (snap.armFailureReason) return 'error';
    if (
      snap.battery?.level === 'warning' ||
      snap.battery?.level === 'critical' ||
      snap.temperature?.level === 'warning' ||
      snap.temperature?.level === 'critical' ||
      snap.status === STATES.GRACE ||
      (snap.dryRun && snap.armSimulated)
    ) {
      return 'warning';
    }
    if (snap.protected) return 'protected';
    return 'idle';
  }

  function getTrayDetails(snap) {
    const canStop =
      snap.status === STATES.ARMING ||
      snap.status === STATES.LISTENING ||
      snap.status === STATES.GRACE;

    const primary = snap.media?.primaryPlayer;
    const trackLine = primary
      ? sanitizeText(`${primary.name}: ${primary.title || primary.status}`, 56)
      : 'No media playing';

    return {
      canStop,
      trackLine,
      autoActivate: Boolean(snap.settings?.autoActivate),
      statusLabel: snap.statusLabel,
      dryRun: Boolean(snap.dryRun),
      isShutdown: snap.lidClosedPauseAction !== 'suspend'
    };
  }

  function buildMenu(snap, details) {
    const template = [
      {
        label: `${APP_NAME} — ${details.statusLabel}${details.dryRun ? ' [DRY RUN]' : ''}`,
        enabled: false
      },
      {
        label: details.trackLine,
        enabled: false
      },
      { type: 'separator' },
      {
        label: 'Open Window',
        click: () => onOpenWindow()
      },
      {
        label: 'Auto-activate',
        type: 'checkbox',
        checked: details.autoActivate,
        click: (menuItem) => {
          coordinator.updateSettings({ autoActivate: Boolean(menuItem.checked) });
        }
      },
      {
        label: 'Stop Listening Mode',
        enabled: details.canStop,
        click: () => {
          coordinator.stopListening().catch((err) => {
            logger?.error('Tray stopListening failed', { error: err.message });
          });
        }
      },
      {
        label: details.isShutdown ? 'Finish & Shut Down…' : 'Finish & Sleep…',
        click: () => {
          onConfirmFinishAndSleep().catch((err) => {
            logger?.error('Tray Finish action failed', { error: err.message });
          });
        }
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => onQuit()
      }
    ];

    return Menu.buildFromTemplate(template);
  }

  function update(snap) {
    if (!tray) return;
    const nextVariant = pickIconVariant(snap);
    if (nextVariant !== currentVariant) {
      currentVariant = nextVariant;
      tray.setImage(icons[nextVariant] || icons.idle);
    }
    const details = getTrayDetails(snap);
    const key = [
      nextVariant,
      details.statusLabel,
      details.dryRun,
      details.canStop,
      details.autoActivate,
      details.isShutdown,
      details.trackLine
    ].join('|');
    if (key === lastTrayKey) {
      return;
    }
    lastTrayKey = key;
    tray.setToolTip(`${APP_NAME}: ${details.statusLabel}${details.dryRun ? ' (DRY RUN)' : ''}`);
    tray.setContextMenu(buildMenu(snap, details));
  }

  function init(initialSnap) {
    try {
      tray = new Tray(icons.idle);
      tray.on('click', () => onOpenWindow());
      tray.on('double-click', () => onOpenWindow());
      update(initialSnap);
      logger?.info('System tray initialized');
      return true;
    } catch (err) {
      logger?.warn('Failed to initialize system tray', { error: err.message });
      return false;
    }
  }

  function destroy() {
    if (tray) {
      tray.destroy();
      tray = null;
    }
  }

  return {
    init,
    update,
    destroy,
    isInitialized: () => Boolean(tray)
  };
}

module.exports = {
  createTrayManager
};

