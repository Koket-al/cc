'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  STATES,
  END_TRIGGERS,
  getEffectiveLidClosedPauseMs,
  createInitialState,
  transition
} = require('../src/core/session');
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

const CFG = {
  autoActivate: true,
  playbackDebounceMs: 3000,
  idleTimeoutMs: 20 * 60 * 1000,
  lidClosedPauseTimeoutMs: 20 * 60 * 1000,
  lidClosedPauseAction: 'shutdown',
  finishPowerAction: 'shutdown',
  lockOnLidClose: true,
  displayOffOnLidClose: true
};

test('Effective lid-closed pause timeout uses min(lidClosedPauseTimeoutMs, idleTimeoutMs) and 0 disables', () => {
  assert.equal(getEffectiveLidClosedPauseMs({ idleTimeoutMs: 1200000, lidClosedPauseTimeoutMs: 1200000 }), 1200000);
  assert.equal(getEffectiveLidClosedPauseMs({ idleTimeoutMs: 60000, lidClosedPauseTimeoutMs: 1200000 }), 60000);
  assert.equal(getEffectiveLidClosedPauseMs({ idleTimeoutMs: 1200000, lidClosedPauseTimeoutMs: 0 }), 0);
});

test('Pause with lid closed finishes at 20m timeout and requests shutdown without confirmation', () => {
  let state = {
    ...createInitialState(true),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100']
  };

  let res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 1000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.GRACE);
  assert.equal(state.lidClosedPauseStartedAt, 1000);
  const lidPauseEff = res.effects.find((e) => e.type === 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT');
  assert.ok(lidPauseEff);
  assert.equal(lidPauseEff.delayMs, 1200000);

  res = transition(state, { type: 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED', now: 1201000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.FINISHING);
  assert.equal(state.suspendRequested, true);
  assert.equal(state.powerAction, 'shutdown');
  assert.equal(state.lidClosedPauseStartedAt, null);
  const td = res.effects.find((e) => e.type === 'RUN_TEARDOWN');
  assert.equal(td.reason, END_TRIGGERS.LID_CLOSED_PAUSE_TIMEOUT);
  assert.equal(td.suspendRequested, true);
  assert.equal(td.powerAction, 'shutdown');
});

test('Resuming playback resets the lid-closed pause timer', () => {
  let state = {
    ...createInitialState(true),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100']
  };

  // Pause at t=1000 -> Grace
  let res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 1000 }, CFG);
  state = res.state;
  assert.equal(state.lidClosedPauseStartedAt, 1000);

  // Resume at t=15000 -> Listening, cancels timer
  res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: ['brave.instance100'], now: 15000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.LISTENING);
  assert.equal(state.lidClosedPauseStartedAt, null);
  assert.ok(res.effects.some((e) => e.type === 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT'));

  // Pause again at t=100000 -> new 20m timer starting from 100000
  res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 100000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.GRACE);
  assert.equal(state.lidClosedPauseStartedAt, 100000);
  const lidPauseEff = res.effects.find((e) => e.type === 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT');
  assert.equal(lidPauseEff.delayMs, 1200000);
});

test('Opening the lid cancels the lid-closed pause timer while keeping normal Grace active', () => {
  let state = {
    ...createInitialState(true),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100']
  };

  state = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 2000 }, CFG).state;
  assert.equal(state.lidClosedPauseStartedAt, 2000);

  const res = transition(state, { type: 'LID_CHANGED', lidIsClosed: false, now: 20000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.GRACE);
  assert.equal(state.lidIsClosed, false);
  assert.equal(state.lidClosedPauseStartedAt, null);
  assert.ok(res.effects.some((e) => e.type === 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT'));
  assert.ok(res.effects.some((e) => e.type === 'HANDLE_PROTECTED_LID_OPEN'));

  // Stale lid-closed pause expiry after lid opened does nothing
  const stale = transition(state, { type: 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED', now: 62000 }, CFG);
  assert.equal(stale.state.status, STATES.GRACE);
  assert.deepEqual(stale.effects, []);
});

test('A 10-second gap between songs while lid closed does not trigger sleep', () => {
  let state = {
    ...createInitialState(true),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100']
  };

  // Track ends -> Grace at t=10000
  let res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 10000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.GRACE);

  // Next track begins 10s later at t=20000
  res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: ['brave.instance100'], now: 20000 }, CFG);
  state = res.state;
  assert.equal(state.status, STATES.LISTENING);
  assert.equal(state.lidClosedPauseStartedAt, null);
  assert.ok(res.effects.some((e) => e.type === 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT'));
  assert.equal(res.effects.some((e) => e.type === 'RUN_TEARDOWN'), false);
});

test('Two players active: pausing one while the other keeps Playing does not trigger timer', () => {
  let state = {
    ...createInitialState(true),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100', 'rhythmbox']
  };

  const res = transition(
    state,
    { type: 'MEDIA_UPDATED', playingPlayerIds: ['rhythmbox'], now: 5000 },
    CFG
  );
  assert.equal(res.state.status, STATES.LISTENING);
  assert.equal(res.state.lidClosedPauseStartedAt, null);
  assert.deepEqual(res.effects, []);
});

test('Value 0 disables lidClosedPauseTimeoutSec so only normal idle timeout applies', () => {
  const disabledCfg = { ...CFG, lidClosedPauseTimeoutMs: 0 };
  let state = {
    ...createInitialState(true),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100']
  };

  const res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 1000 }, disabledCfg);
  state = res.state;
  assert.equal(state.status, STATES.GRACE);
  assert.equal(state.lidClosedPauseStartedAt, null);
  assert.equal(res.effects.some((e) => e.type === 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT'), false);
  assert.ok(res.effects.some((e) => e.type === 'SCHEDULE_IDLE_TIMEOUT' && e.delayMs === CFG.idleTimeoutMs));

  const expired = transition(state, { type: 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED', now: 61000 }, disabledCfg);
  assert.equal(expired.state.status, STATES.GRACE);

  const idleExpired = transition(state, { type: 'IDLE_TIMEOUT_ELAPSED', now: 1201000 }, disabledCfg);
  assert.equal(idleExpired.state.status, STATES.FINISHING);
  assert.equal(idleExpired.state.powerAction, 'shutdown');
});

test('Idle never auto-arms on playback when lid is already closed', () => {
  const state = createInitialState(true);
  const res = transition(
    state,
    { type: 'MEDIA_UPDATED', playingPlayerIds: ['brave.instance100'], now: 1000 },
    CFG
  );
  assert.equal(res.state.status, STATES.IDLE);
  assert.deepEqual(res.effects, []);
});

test('Coordinator with fake runner in dry-run enforces lid-closed pause expiry end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-lidpause-'));
  try {
    const configPath = path.join(tmpDir, 'settings.json');
    const stateFile = path.join(tmpDir, 'original-settings.json');
    const settingsStore = createSettingsStore({ configPath });
    // Configure very small normal idleTimeoutMinutes=1 and pause=15s -> min(15s, 60s)=15s,
    // and override timer execution cleanly via mocked setTimeout? Better: test coordinator snapshot & dispatch!
    settingsStore.save({ playbackDebounceMs: 500, idleTimeoutMinutes: 15, lidClosedPauseTimeoutSec: 15 });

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
    const upowerSnap = { available: true, source: 'upower', onBattery: false, lidIsClosed: false, lidIsPresent: true, batteryPresent: true, percentage: 90, state: 'charging' };
    const upowerEmitter = Object.assign(new EventEmitter(), {
      start: async () => upowerSnap,
      stop: () => {},
      refresh: async () => upowerSnap,
      readSnapshot: async () => upowerSnap,
      getSnapshot: () => upowerSnap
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

    await coordinator.start();
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(coordinator.getSnapshot().status, STATES.LISTENING);

    // Close lid -> still Listening, and lock passes native Cinnamon away-message
    runner.clearBlockedHistory();
    upowerEmitter.emit('lid', { lidIsClosed: true, lidIsPresent: true, source: 'upower' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(coordinator.getSnapshot().status, STATES.LISTENING);
    const lockOnClose = runner.getBlockedHistory().find(
      (b) => b.cmd === 'cinnamon-screensaver-command' && b.args[0] === '--lock'
    );
    assert.ok(lockOnClose);
    assert.equal(lockOnClose.args[1], '--away-message');
    assert.match(lockOnClose.args[2], /Closed Chord: Listening Mode active/);

    // Pause playback -> Grace with lidClosedPauseStartedAt populated (15s effective)
    mprisEmitter.emit('players', [{ id: 'brave.instance1', name: 'Brave', status: 'Paused', title: 'Song', artist: 'Artist', canControl: true, canPause: true }]);
    await new Promise((r) => setTimeout(r, 30));
    const graceSnap = coordinator.getSnapshot();
    assert.equal(graceSnap.status, STATES.GRACE);
    assert.equal(graceSnap.lidClosedPauseEffectiveMs, 15000);
    assert.ok(graceSnap.lidClosedPauseStartedAt !== null);

    // Trigger expiry -> runs teardown (dry-run blocks lock/gsettings/suspend) and returns to Idle
    runner.clearBlockedHistory();
    await coordinator.dispatch({ type: 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED', now: Date.now() + 16000 });
    const endSnap = coordinator.getSnapshot();
    assert.equal(endSnap.status, STATES.IDLE);
    const blocked = runner.getBlockedHistory();
    assert.ok(
      blocked.some(
        (b) =>
          b.cmd === 'cinnamon-screensaver-command' &&
          b.args[0] === '--lock' &&
          b.args[1] === '--away-message' &&
          b.args[2] === ''
      )
    );
    assert.ok(blocked.some((b) => b.cmd === 'systemctl' && b.args[0] === 'poweroff'));

    // Coordinator with lidIsClosed=true after start won't auto-arm when Idle if restarted closed;
    // here lid started open, armed Listening, then closed -> now test setting lidClosedPauseAction='suspend'
    settingsStore.save({ lidClosedPauseAction: 'suspend' });
    upowerEmitter.emit('lid', { lidIsClosed: false, lidIsPresent: true, source: 'upower' });
    await new Promise((r) => setTimeout(r, 30));
    mprisEmitter.emit('players', [{ id: 'brave.instance1', name: 'Brave', status: 'Playing', title: 'Song', artist: 'Artist', canControl: true, canPause: true }]);
    await new Promise((r) => setTimeout(r, 600));
    upowerEmitter.emit('lid', { lidIsClosed: true, lidIsPresent: true, source: 'upower' });
    await new Promise((r) => setTimeout(r, 30));
    mprisEmitter.emit('players', [{ id: 'brave.instance1', name: 'Brave', status: 'Paused', title: 'Song', artist: 'Artist', canControl: true, canPause: true }]);
    await new Promise((r) => setTimeout(r, 30));
    runner.clearBlockedHistory();
    await coordinator.dispatch({ type: 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED', now: Date.now() + 16000 });
    assert.ok(runner.getBlockedHistory().some((b) => b.cmd === 'systemctl' && b.args[0] === 'suspend'));

    await coordinator.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

