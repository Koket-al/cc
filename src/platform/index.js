'use strict';

const { resolveStatePaths } = require('../core/defaults');
const { createCommandRunner } = require('./linux/exec');
const { createGSettingsAdapter } = require('./linux/gsettings');
const { createHwmonReader } = require('./linux/hwmon');
const { createUPowerAdapter } = require('./linux/upower');
const { createLogindAdapter } = require('./linux/logind');
const { createMprisAdapter } = require('./linux/mpris');
const { createInhibitorAdapter } = require('./linux/inhibitor');
const { createScreensaverAdapter } = require('./linux/screensaver');
const { createDpmsAdapter } = require('./linux/dpms');
const { createPowerProfileAdapter } = require('./linux/powerprofile');
const { createSuspendAdapter } = require('./linux/suspend');
const { createRecoveryManager } = require('./linux/recovery');
const { spawnWatchdog } = require('./linux/watchdog');

/**
 * Create the platform integration layer. Only Linux is supported in v1.
 * Services and core modules must only interact with this interface.
 *
 * @param {{
 *   dryRun?: boolean,
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   runner?: ReturnType<typeof createCommandRunner>,
 *   statePaths?: ReturnType<typeof resolveStatePaths>
 * }} [options]
 */
function createPlatform(options = {}) {
  if (process.platform !== 'linux') {
    throw new Error(`Unsupported platform: ${process.platform}. Closed Chord v1 supports Linux Mint only.`);
  }

  const logger = options.logger || {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
  const statePaths = options.statePaths || resolveStatePaths();
  const runner = options.runner || createCommandRunner({
    dryRun: options.dryRun !== undefined ? options.dryRun : true,
    logger
  });

  const gsettings = createGSettingsAdapter({ runner });
  const hwmon = createHwmonReader();
  const upower = createUPowerAdapter({ runner, logger });
  const logind = createLogindAdapter({ runner, logger });
  const mpris = createMprisAdapter({ runner, logger });
  const inhibitor = createInhibitorAdapter({ runner, logger });
  const screensaver = createScreensaverAdapter({ runner, logger });
  const dpms = createDpmsAdapter({ runner, logger });
  const powerprofile = createPowerProfileAdapter({ runner, logger });
  const suspend = createSuspendAdapter({ runner, logger });
  const recovery = createRecoveryManager({
    gsettings,
    powerprofile,
    upower,
    screensaver,
    suspend,
    stateFile: statePaths.originalSettingsFile,
    logger
  });

  return {
    name: 'linux',
    statePaths,
    runner,
    gsettings,
    hwmon,
    upower,
    logind,
    mpris,
    inhibitor,
    screensaver,
    dpms,
    powerprofile,
    suspend,
    recovery,
    spawnWatchdog: (opts) => spawnWatchdog({ ...opts, logger })
  };
}

module.exports = {
  createPlatform
};
