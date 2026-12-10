#!/usr/bin/env node
'use strict';

const { createLogger } = require('../src/core/logger');
const { resolveStatePaths } = require('../src/core/defaults');
const { createPlatform } = require('../src/platform');

async function runRecover() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const noSuspend = args.has('--no-suspend');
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

  console.log(`Found recovery file: ${statePaths.originalSettingsFile}`);
  const result = await platform.recovery.restoreAndVerify({
    dryRun,
    handleClosedLidOnRecovery: !dryRun && !noSuspend
  });

  if (!result.ok) {
    console.error('Recovery FAILED:', result.error);
    return 1;
  }

  console.log('Recovery succeeded:', JSON.stringify(result.restoredKeys));
  return 0;
}

if (require.main === module) {
  runRecover()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error('Recover error:', err);
      process.exitCode = 1;
    });
}

module.exports = {
  runRecover
};
