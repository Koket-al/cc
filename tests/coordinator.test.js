'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createSettingsStore } = require('../src/core/settings');
const { createCoordinator } = require('../src/core/coordinator');
const { createMediaService } = require('../src/services/media');
const { createLidService } = require('../src/services/lid');
const { createBatteryService } = require('../src/services/battery');
const { createTemperatureService } = require('../src/services/temperature');
const { createPowerService } = require('../src/services/power');
const { createCommandRunner } = require('../src/platform/linux/exec');
const { createGSettingsAdapter } = require('../src/platform/linux/gsettings');
const { createInhibitorAdapter } = require('../src/platform/linux/inhibitor');
const { createScreensaverAdapter } = require('../src/platform/linux/screensaver');
const { createDpmsAdapter } = require('../src/platform/linux/dpms');
const { createSuspendAdapter } = require('../src/platform/linux/suspend');
const { createRecoveryManager } = require('../src/platform/linux/recovery');
const { STATES } = require('../src/core/session');

test('Coordinator drives dry-run lifecycle cleanly with zero mutating commands', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-coord-'));
  try {
    const configPath = path.join(tmpDir, 'settings.json');
    const stateFile = path.join(tmpDir, 'original-settings.json');
    const settingsStore = createSettingsStore({ configPath });
    settingsStore.save({ playbackDebounceMs: 500, idleTimeoutMinutes: 1 });

    const runner = createCommandRunner({
      dryRun: true,
      execFileImpl: (cmd, args, _opts, cb) => {
        if (cmd === 'gsettings' && args[0] === 'list-recursively') {
          return cb(
            null,
            "org.cinnamon.settings-daemon.plugins.power lid-close-ac-action 'suspend'\n" +
            "org.cinnamon.settings-daemon.plugins.power lid-close-battery-action 'suspend'\n",
            ''
          );
        }
        if (cmd === 'gsettings' && args[0] === 'range') {
          return cb(null, "enum\n'blank'\n'suspend'\n'nothing'\n", '');
        }
        if (cmd === 'xset' && args[0] === 'q') {
          return cb(null, 'DPMS is Enabled\n  Monitor is On\n', '');
        }
        return cb(null, '', '');
      },
      spawnImpl: () => new EventEmitter()
    });

    const mprisEmitter = Object.assign(new EventEmitter(), {
      start: async () => [{ id: 'brave.instance1', name: 'Brave', status: 'Playing', title: 'Song', artist: 'Artist', canControl: true, canPause: true }],
      stop: () => {},
      refreshPlayers: async () => [],
      stopOrPausePlayer: async (id) => ({ playerId: id, ok: true, dryRun: true, action: 'stop' }),
      getPlayers: () => []
    });
    const upowerEmitter = Object.assign(new EventEmitter(), {
      start: async () => ({ available: true, source: 'upower', onBattery: false, lidIsClosed: false, lidIsPresent: true, batteryPresent: true, percentage: 90, state: 'charging' }),
      stop: () => {},
      refresh: async () => ({ available: true, source: 'upower', onBattery: false, lidIsClosed: false, lidIsPresent: true, batteryPresent: true, percentage: 90, state: 'charging' }),
      readSnapshot: async () => ({ available: true, lidIsClosed: false }),
      getSnapshot: () => ({ available: true, source: 'upower', onBattery: false, lidIsClosed: false, lidIsPresent: true, batteryPresent: true, percentage: 90, state: 'charging' })
    });
    const logindEmitter = Object.assign(new EventEmitter(), {
      start: async () => ({ ok: true, lidClosed: false }),
      stop: () => {},
      getLidClosed: async () => ({ ok: true, lidClosed: false })
    });

    const gsettings = createGSettingsAdapter({ runner });
    const screensaver = createScreensaverAdapter({ runner });
    const dpms = createDpmsAdapter({ runner });
    const suspend = createSuspendAdapter({ runner });
    const recovery = createRecoveryManager({ gsettings, upower: upowerEmitter, screensaver, suspend, stateFile });
    const inhibitor = createInhibitorAdapter({ runner });

    const platform = {
      runner,
      gsettings,
      inhibitor,
      screensaver,
      dpms,
      suspend,
      recovery,
      upower: upowerEmitter,
      statePaths: { originalSettingsFile: stateFile },
      spawnWatchdog: () => ({ pid: null, stop: () => {} })
    };

    const mediaService = createMediaService({ mpris: mprisEmitter, getIgnoredPlayers: () => settingsStore.get().ignoredPlayers });
    const lidService = createLidService({ upower: upowerEmitter, logind: logindEmitter });
    const batteryService = createBatteryService({ upower: upowerEmitter, getSettings: () => settingsStore.get() });
    const temperatureService = createTemperatureService({
      hwmon: { readTemperature: () => ({ available: true, celsius: 58, source: 'hwmon:coretemp:Package id 0' }) },
      getSettings: () => settingsStore.get(),
      isLidClosed: () => lidService.getState().lidIsClosed
    });
    const powerService = createPowerService({ platform, mediaService });

    const coordinator = createCoordinator({
      platform,
      settingsStore,
      mediaService,
      lidService,
      batteryService,
      temperatureService,
      powerService
    });

    const initial = await coordinator.start();
    assert.equal(initial.dryRun, true);
    assert.equal(initial.status, STATES.IDLE);

    // Wait past 500ms debounce so dry-run Listening mode arms
    await new Promise((r) => setTimeout(r, 650));
    const snap = coordinator.getSnapshot();
    assert.equal(snap.status, STATES.LISTENING);
    assert.equal(snap.armSimulated, true);
    assert.equal(snap.protected, false, 'dry-run must never claim live protection');

    await coordinator.finishAndSleep();
    const afterFinish = coordinator.getSnapshot();
    assert.equal(afterFinish.status, STATES.IDLE);
    assert.ok(runner.getBlockedHistory().length >= 3);
    await coordinator.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

