'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_SETTINGS, APP_ID, APP_NAME } = require('./defaults');
const { sanitizeText } = require('../utils/sanitize');

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function normalizeLidClosedPauseTimeoutSec(value) {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_SETTINGS.lidClosedPauseTimeoutSec;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return DEFAULT_SETTINGS.lidClosedPauseTimeoutSec;
  }
  const rounded = Math.round(num);
  if (rounded <= 0) {
    return 0;
  }
  return Math.min(3600, Math.max(15, rounded));
}

function normalizeLidClosedPauseAction(value) {
  return value === 'suspend' ? 'suspend' : 'shutdown';
}

/**
 * Validate and normalize partial or loaded settings onto `DEFAULT_SETTINGS`.
 * @param {Record<string, any>} raw
 */
function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ignored = Array.isArray(src.ignoredPlayers)
    ? [...new Set(src.ignoredPlayers.map((p) => sanitizeText(p, 64)).filter(Boolean))]
    : [...DEFAULT_SETTINGS.ignoredPlayers];

  const batteryCriticalPct = clampNumber(
    src.batteryCriticalPct,
    2,
    50,
    DEFAULT_SETTINGS.batteryCriticalPct
  );
  const batteryWarningPct = Math.max(
    batteryCriticalPct + 1,
    clampNumber(src.batteryWarningPct, 5, 80, DEFAULT_SETTINGS.batteryWarningPct)
  );

  const tempOpenWarningC = clampNumber(src.tempOpenWarningC, 50, 100, DEFAULT_SETTINGS.tempOpenWarningC);
  const tempOpenCriticalC = Math.max(
    tempOpenWarningC + 1,
    clampNumber(src.tempOpenCriticalC, 55, 105, DEFAULT_SETTINGS.tempOpenCriticalC)
  );

  const tempClosedWarningC = clampNumber(src.tempClosedWarningC, 45, 95, DEFAULT_SETTINGS.tempClosedWarningC);
  const tempClosedCriticalC = Math.max(
    tempClosedWarningC + 1,
    clampNumber(src.tempClosedCriticalC, 50, 100, DEFAULT_SETTINGS.tempClosedCriticalC)
  );

  return {
    autoActivate: src.autoActivate !== undefined ? Boolean(src.autoActivate) : DEFAULT_SETTINGS.autoActivate,
    playbackDebounceMs: clampNumber(src.playbackDebounceMs, 500, 15000, DEFAULT_SETTINGS.playbackDebounceMs),
    idleTimeoutMinutes: clampNumber(src.idleTimeoutMinutes, 1, 240, DEFAULT_SETTINGS.idleTimeoutMinutes),
    lidClosedPauseTimeoutSec: normalizeLidClosedPauseTimeoutSec(src.lidClosedPauseTimeoutSec),
    lidClosedPauseAction: normalizeLidClosedPauseAction(src.lidClosedPauseAction),
    batteryWarningPct,
    batteryCriticalPct,
    tempOpenWarningC,
    tempOpenCriticalC,
    tempClosedWarningC,
    tempClosedCriticalC,
    sampleIntervalMs: clampNumber(src.sampleIntervalMs, 1000, 30000, DEFAULT_SETTINGS.sampleIntervalMs),
    displayReassertIntervalMs: clampNumber(
      src.displayReassertIntervalMs,
      5000,
      120000,
      DEFAULT_SETTINGS.displayReassertIntervalMs
    ),
    lockOnLidClose: src.lockOnLidClose !== undefined ? Boolean(src.lockOnLidClose) : DEFAULT_SETTINGS.lockOnLidClose,
    displayOffOnLidClose:
      src.displayOffOnLidClose !== undefined ? Boolean(src.displayOffOnLidClose) : DEFAULT_SETTINGS.displayOffOnLidClose,
    powerSaverOnLidClose:
      src.powerSaverOnLidClose !== undefined ? Boolean(src.powerSaverOnLidClose) : DEFAULT_SETTINGS.powerSaverOnLidClose,
    globalShortcut: sanitizeText(src.globalShortcut ?? DEFAULT_SETTINGS.globalShortcut, 64),
    ignoredPlayers: ignored,
    startAtLogin: src.startAtLogin !== undefined ? Boolean(src.startAtLogin) : DEFAULT_SETTINGS.startAtLogin
  };
}

/**
 * Manage persistent JSON settings in Electron's user-data directory and
 * optional XDG autostart entry.
 *
 * @param {{ configPath: string, autostartDir?: string, execPath?: string, logger?: any }} options
 */
function createSettingsStore({
  configPath,
  autostartDir = path.join(os.homedir(), '.config', 'autostart'),
  execPath = process.execPath,
  logger
}) {
  let current = normalizeSettings(DEFAULT_SETTINGS);

  function load() {
    try {
      if (fs.existsSync(configPath)) {
        const text = fs.readFileSync(configPath, 'utf8');
        current = normalizeSettings(JSON.parse(text));
      } else {
        current = normalizeSettings(DEFAULT_SETTINGS);
      }
    } catch (err) {
      logger?.warn('Failed to load settings, using defaults', { error: err.message });
      current = normalizeSettings(DEFAULT_SETTINGS);
    }
    return { ...current };
  }

  function save(nextPartial) {
    const merged = normalizeSettings({ ...current, ...(nextPartial || {}) });
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${configPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, configPath);
    current = merged;
    syncAutostart(current.startAtLogin);
    return { ...current };
  }

  function syncAutostart(enabled) {
    const desktopPath = path.join(autostartDir, `${APP_ID}.desktop`);
    try {
      if (!enabled) {
        if (fs.existsSync(desktopPath)) {
          fs.unlinkSync(desktopPath);
        }
        return;
      }
      fs.mkdirSync(autostartDir, { recursive: true });
      const execCmd = process.env.APPIMAGE || execPath;
      const content = [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${APP_NAME}`,
        `Exec="${execCmd}"`,
        `Icon=${APP_ID}`,
        'Comment=Keep music playing safely with the laptop lid closed',
        'Categories=AudioVideo;Utility;',
        'X-GNOME-Autostart-enabled=true',
        ''
      ].join('\n');
      fs.writeFileSync(desktopPath, content, 'utf8');
    } catch (err) {
      logger?.warn('Failed to update autostart entry', { error: err.message });
    }
  }

  return {
    load,
    save,
    get: () => ({ ...current }),
    syncAutostart
  };
}

module.exports = {
  normalizeSettings,
  createSettingsStore
};

