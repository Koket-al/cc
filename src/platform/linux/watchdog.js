#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { createLogger } = require('../../core/logger');
const { resolveStatePaths } = require('../../core/defaults');
const { createCommandRunner } = require('./exec');
const { createGSettingsAdapter } = require('./gsettings');
const { createPowerProfileAdapter } = require('./powerprofile');
const { createUPowerAdapter } = require('./upower');
const { createScreensaverAdapter } = require('./screensaver');
const { createSuspendAdapter } = require('./suspend');
const { createRecoveryManager } = require('./recovery');

/**
 * Check whether a PID is still alive.
 * @param {number} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

/**
 * Evaluate one watchdog poll cycle: if `original-settings.json` is missing,
 * nothing remains to guard; if the parent PID is dead while the file still
 * exists, restore settings (and lock + suspend if the lid is closed).
 *
 * @param {{
 *   parentPid: number,
 *   stateFile: string,
 *   recovery: { hasPendingRecovery: Function, restoreAndVerify: Function },
 *   dryRun?: boolean,
 *   isPidAliveImpl?: (pid: number) => boolean,
 *   logger?: any
 * }} options
 */
async function evaluateWatchdogTick({
  parentPid,
  stateFile,
  recovery,
  dryRun = true,
  isPidAliveImpl = isPidAlive,
  logger
}) {
  if (!recovery.hasPendingRecovery()) {
    return { action: 'exit-clean', reason: 'state-file-gone' };
  }

  if (isPidAliveImpl(parentPid)) {
    return { action: 'wait', reason: 'parent-alive' };
  }

  logger?.warn('Watchdog detected missing parent process with active state file; recovering', {
    parentPid,
    stateFile,
    dryRun
  });

  const result = await recovery.restoreAndVerify({
    dryRun,
    handleClosedLidOnRecovery: !dryRun
  });
  return {
    action: 'recovered',
    result
  };
}

/**
 * Spawn a detached watchdog process guarding `original-settings.json` for `parentPid`.
 * @param {{
 *   stateFile: string,
 *   dryRun: boolean,
 *   parentPid?: number,
 *   spawnImpl?: Function,
 *   execPath?: string,
 *   logger?: any
 * }} options
 */
function spawnWatchdog({
  stateFile,
  dryRun,
  parentPid = process.pid,
  spawnImpl = spawn,
  execPath = process.execPath,
  logger
}) {
  const args = [__filename, String(parentPid), stateFile, dryRun ? '1' : '0'];
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

  const child = spawnImpl(execPath, args, {
    detached: true,
    stdio: 'ignore',
    env
  });
  if (typeof child.unref === 'function') {
    child.unref();
  }
  logger?.debug('Spawned detached watchdog process', { pid: child.pid, parentPid, dryRun });
  return {
    pid: child.pid,
    stop: () => {
      try {
        if (child.pid) {
          process.kill(child.pid, 'SIGTERM');
        }
      } catch {
        // Ignore if already exited
      }
    }
  };
}

async function runWatchdogDaemon() {
  const parentPid = Number.parseInt(process.argv[2], 10);
  const paths = resolveStatePaths();
  const stateFile = process.argv[3] || paths.originalSettingsFile;
  const dryRun = process.argv[4] !== '0';

  const logger = createLogger({
    level: 'info',
    logsDir: paths.logsDir,
    fileName: 'watchdog.log',
    writeToFile: !dryRun
  });

  const runner = createCommandRunner({ dryRun, logger });
  const gsettings = createGSettingsAdapter({ runner });
  const powerprofile = createPowerProfileAdapter({ runner, logger });
  const upower = createUPowerAdapter({ runner, logger });
  const screensaver = createScreensaverAdapter({ runner, logger });
  const suspend = createSuspendAdapter({ runner, logger });
  const recovery = createRecoveryManager({
    gsettings,
    powerprofile,
    upower,
    screensaver,
    suspend,
    stateFile,
    logger
  });

  let stopping = false;
  process.on('SIGTERM', () => {
    stopping = true;
    process.exit(0);
  });
  process.on('SIGINT', () => {
    stopping = true;
    process.exit(0);
  });

  while (!stopping) {
    const tick = await evaluateWatchdogTick({
      parentPid,
      stateFile,
      recovery,
      dryRun,
      logger
    });
    if (tick.action === 'exit-clean' || tick.action === 'recovered') {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

if (require.main === module) {
  runWatchdogDaemon().catch((err) => {
    console.error('Watchdog error:', err);
    process.exitCode = 1;
  });
}

module.exports = {
  isPidAlive,
  evaluateWatchdogTick,
  spawnWatchdog
};

