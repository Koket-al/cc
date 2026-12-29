'use strict';

const os = require('node:os');
const path = require('node:path');

const APP_NAME = 'Closed Chord';
const APP_ID = 'closed-chord';

/**
 * Resolve XDG state directory paths for persistence and logs.
 * @param {string} [homeDir]
 * @returns {{ stateDir: string, logsDir: string, originalSettingsFile: string, heartbeatFile: string }}
 */
function resolveStatePaths(homeDir = os.homedir()) {
  const baseState = process.env.XDG_STATE_HOME || path.join(homeDir, '.local', 'state');
  const stateDir = path.join(baseState, APP_ID);
  return {
    stateDir,
    logsDir: path.join(stateDir, 'logs'),
    originalSettingsFile: path.join(stateDir, 'original-settings.json'),
    heartbeatFile: path.join(stateDir, 'session-heartbeat.json')
  };
}

const GSETTINGS_POWER_SCHEMA = 'org.cinnamon.settings-daemon.plugins.power';
const LID_CLOSE_KEY_PREFIX = 'lid-close';
const LID_ACTION_KEYS = Object.freeze([
  'lid-close-ac-action',
  'lid-close-battery-action'
]);
const SAFE_LID_ACTION = 'nothing';

/** @type {Readonly<Record<string, any>>} */
const DEFAULT_SETTINGS = Object.freeze({
  autoActivate: true,
  playbackDebounceMs: 3000,
  idleTimeoutMinutes: 20,
  lidClosedPauseTimeoutSec: 1200,
  lidClosedPauseAction: 'shutdown',
  batteryWarningPct: 20,
  batteryCriticalPct: 10,
  tempOpenWarningC: 80,
  tempOpenCriticalC: 90,
  tempClosedWarningC: 75,
  tempClosedCriticalC: 85,
  sampleIntervalMs: 5000,
  displayReassertIntervalMs: 30000,
  lockOnLidClose: true,
  displayOffOnLidClose: true,
  powerSaverOnLidClose: true,
  globalShortcut: '',
  ignoredPlayers: [],
  startAtLogin: false
});

module.exports = {
  APP_NAME,
  APP_ID,
  resolveStatePaths,
  GSETTINGS_POWER_SCHEMA,
  LID_CLOSE_KEY_PREFIX,
  LID_ACTION_KEYS,
  SAFE_LID_ACTION,
  DEFAULT_SETTINGS
};

