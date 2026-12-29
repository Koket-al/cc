'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createCommandRunner } = require('../src/platform/linux/exec');
const { createGSettingsAdapter } = require('../src/platform/linux/gsettings');
const { createInhibitorAdapter } = require('../src/platform/linux/inhibitor');
const { createScreensaverAdapter, sanitizeAwayMessage } = require('../src/platform/linux/screensaver');
const { createDpmsAdapter } = require('../src/platform/linux/dpms');
const { createPowerProfileAdapter } = require('../src/platform/linux/powerprofile');
const { createSuspendAdapter } = require('../src/platform/linux/suspend');
const { createRecoveryManager } = require('../src/platform/linux/recovery');
const { createPowerService } = require('../src/services/power');

const GSETTINGS_FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'gsettings-power.txt'),
  'utf8'
);

function makeFakeHarness({
  dryRun = true,
  failReadbackKey = null,
  omitInhibitorFromList = false,
  lockFails = false,
  suspendRefused = false,
  lidIsClosed = false,
  initialPowerProfile = 'balanced',
  powerProfileUnavailable = false,
  monitorState = 'On'
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
  const stateFile = path.join(tmpDir, 'original-settings.json');
  const gsettingsState = {
    'lid-close-ac-action': "'suspend'",
    'lid-close-battery-action': "'suspend'",
    'lid-close-suspend-with-external-monitor': 'false',
    'inhibit-lid-switch': 'true'
  };
  let powerProfileState = initialPowerProfile;
  const executedCommands = [];
  const playerActions = [];

  const execFileImpl = (cmd, args, opts, cb) => {
    executedCommands.push({ cmd, args: [...args] });
    assert.equal(opts.shell, false, 'execFile must never enable shell');

    if (cmd === 'gsettings') {
      const [sub, , key, val] = args;
      if (sub === 'list-recursively') {
        const lines = Object.entries(gsettingsState).map(
          ([k, v]) => `org.cinnamon.settings-daemon.plugins.power ${k} ${v}`
        );
        return cb(null, lines.join('\n'), '');
      }
      if (sub === 'range') {
        return cb(null, "enum\n'blank'\n'suspend'\n'nothing'\n", '');
      }
      if (sub === 'get') {
        return cb(null, `${gsettingsState[key]}\n`, '');
      }
      if (sub === 'set') {
        if (key !== failReadbackKey) {
          gsettingsState[key] = val;
        }
        return cb(null, '', '');
      }
    }

    if (cmd === 'systemd-inhibit' && args[0] === '--list') {
      const line = omitInhibitorFromList
        ? 'koket 1000 koket 14498 csd-power handle-lid-switch Multi block\n'
        : 'koket 1000 koket 99999 closed-chord sleep Active block\n';
      return cb(null, line, '');
    }

    if (cmd === 'cinnamon-screensaver-command') {
      if (args[0] === '--lock') {
        if (lockFails) {
          const err = new Error('lock failed');
          err.code = 1;
          return cb(err, '', 'Screensaver not running');
        }
        return cb(null, '', '');
      }
      if (args[0] === '--query') {
        return cb(null, lockFails ? 'The screensaver is inactive\n' : 'The screensaver is active\n', '');
      }
    }

    if (cmd === 'xset') {
      if (args[0] === 'q') {
        return cb(null, `DPMS is Enabled\n  Monitor is ${monitorState}\n`, '');
      }
      return cb(null, '', '');
    }

    if (cmd === 'powerprofilesctl') {
      if (powerProfileUnavailable) {
        const err = new Error('not found');
        err.code = 'ENOENT';
        return cb(err, '', 'not found');
      }
      if (args[0] === 'get') {
        return cb(null, `${powerProfileState}\n`, '');
      }
      if (args[0] === 'set') {
        powerProfileState = args[1];
        return cb(null, '', '');
      }
    }

    if (cmd === 'systemctl' && (args[0] === 'suspend' || args[0] === 'poweroff')) {
      if (suspendRefused) {
        const err = new Error('Operation inhibited');
        err.code = 1;
        return cb(err, '', 'Operation inhibited by active inhibitor');
      }
      return cb(null, '', '');
    }

    return cb(null, '', '');
  };

  const spawnImpl = (cmd, args) => {
    executedCommands.push({ cmd, args: [...args], spawned: true });
    const child = new EventEmitter();
    child.pid = 99999;
    child.exitCode = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      child.emit('exit', 0, 'SIGTERM');
      return true;
    };
    return child;
  };

  const runner = createCommandRunner({ dryRun, execFileImpl, spawnImpl });
  const gsettings = createGSettingsAdapter({ runner });
  const inhibitor = createInhibitorAdapter({ runner });
  const screensaver = createScreensaverAdapter({ runner });
  const dpms = createDpmsAdapter({ runner });
  const powerprofile = createPowerProfileAdapter({ runner });
  const suspend = createSuspendAdapter({ runner });
  const recovery = createRecoveryManager({
    gsettings,
    powerprofile,
    upower: { readSnapshot: async () => ({ lidIsClosed }) },
    screensaver,
    suspend,
    stateFile
  });

  const mediaService = {
    getSnapshot: () => ({
      players: [
        { id: 'brave.instance15153', status: 'Playing' },
        { id: 'vlc.instance777', status: 'Playing' }
      ],
      playingPlayers: [
        { id: 'brave.instance15153', status: 'Playing' },
        { id: 'vlc.instance777', status: 'Playing' }
      ]
    }),
    stopOrPausePlayers: async (ids) => {
      playerActions.push(...ids);
      return ids.map((id) => ({ playerId: id, ok: true, action: 'pause' }));
    }
  };

  const notifications = [];
  const power = createPowerService({
    platform: {
      runner,
      gsettings,
      inhibitor,
      screensaver,
      dpms,
      powerprofile,
      suspend,
      recovery,
      statePaths: { originalSettingsFile: stateFile },
      spawnWatchdog: () => ({ pid: 88888, stop: () => {} })
    },
    mediaService,
    onNotification: (n) => notifications.push(n)
  });

  return {
    tmpDir,
    stateFile,
    gsettingsState,
    getPowerProfile: () => powerProfileState,
    executedCommands,
    playerActions,
    notifications,
    runner,
    recovery,
    power,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  };
}

test('Dry-run blocks EVERY mutating command while allowing read-only queries', async () => {
  const h = makeFakeHarness({ dryRun: true });
  try {
    const armRes = await h.power.arm();
    assert.equal(armRes.ok, true);
    assert.equal(armRes.dryRun, true);
    assert.equal(armRes.verified, false);

    // GSettings values must remain completely unchanged
    assert.equal(h.gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(h.gsettingsState['lid-close-battery-action'], "'suspend'");

    await h.power.handleProtectedLidClose({ lock: true, displayOff: true });
    await h.power.reassertDisplayOffIfNeeded();
    await h.power.handleProtectedLidOpen();
    await h.power.teardown({
      reason: 'finish-and-sleep',
      suspendRequested: true,
      trackedPlayers: ['brave.instance15153'],
      lidIsClosed: true
    });

    // Verify no mutating commands reached execFileImpl or spawnImpl
    const mutatingSeen = h.executedCommands.filter(
      (c) =>
        (c.cmd === 'gsettings' && c.args[0] === 'set') ||
        c.cmd === 'systemd-inhibit' && c.spawned ||
        (c.cmd === 'cinnamon-screensaver-command' && c.args[0] === '--lock') ||
        (c.cmd === 'xset' && c.args[0] === 'dpms') ||
        c.cmd === 'systemctl'
    );
    assert.deepEqual(mutatingSeen, []);

    // Verify blockedHistory captured all mutating attempts
    const blocked = h.runner.getBlockedHistory();
    assert.ok(blocked.some((b) => b.cmd === 'systemd-inhibit'));
    assert.ok(blocked.some((b) => b.cmd === 'gsettings' && b.args[0] === 'set'));
    assert.ok(blocked.some((b) => b.cmd === 'cinnamon-screensaver-command' && b.args[0] === '--lock'));
    assert.ok(blocked.some((b) => b.cmd === 'xset' && b.args[1] === 'force'));
    assert.ok(blocked.some((b) => b.cmd === 'systemctl' && b.args[0] === 'suspend'));
    assert.equal(fs.existsSync(h.stateFile), false, 'dry-run should not write recovery state');
  } finally {
    h.cleanup();
  }
});

test('Live arming fails closed if gsettings read-back mismatches or inhibitor missing', async () => {
  const h1 = makeFakeHarness({ dryRun: false, failReadbackKey: 'lid-close-battery-action' });
  try {
    const res1 = await h1.power.arm();
    assert.equal(res1.ok, false);
    assert.match(res1.reason, /Read-back mismatch/);
    // Rolled back ac-action back to original 'suspend' and removed recovery file
    assert.equal(h1.gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(fs.existsSync(h1.stateFile), false);
  } finally {
    h1.cleanup();
  }

  const h2 = makeFakeHarness({ dryRun: false, omitInhibitorFromList: true });
  try {
    const res2 = await h2.power.arm();
    assert.equal(res2.ok, false);
    assert.match(res2.reason, /inhibitor/i);
    assert.equal(fs.existsSync(h2.stateFile), false);
  } finally {
    h2.cleanup();
  }
});

test('Live Finish & Sleep stops ONLY tracked player, restores settings, locks, releases inhibitor before suspend', async () => {
  const h = makeFakeHarness({ dryRun: false, lockFails: true });
  try {
    const armRes = await h.power.arm();
    assert.equal(armRes.ok, true);
    assert.equal(armRes.verified, true);
    assert.equal(h.gsettingsState['lid-close-ac-action'], "'nothing'");
    assert.equal(h.gsettingsState['lid-close-battery-action'], "'nothing'");
    assert.equal(fs.existsSync(h.stateFile), true);

    const td = await h.power.teardown({
      reason: 'finish-and-sleep',
      suspendRequested: true,
      trackedPlayers: ['brave.instance15153'], // vlc.instance777 is untracked!
      lidIsClosed: true
    });

    assert.deepEqual(h.playerActions, ['brave.instance15153']);
    assert.equal(h.gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(h.gsettingsState['lid-close-battery-action'], "'suspend'");
    assert.equal(fs.existsSync(h.stateFile), false);
    // Lock failure did NOT abort restore, inhibitor release, or suspend
    assert.equal(td.suspended, true);
    const suspendStep = td.steps.find((s) => s.step === 'suspend');
    assert.equal(suspendStep.ok, true);
    assert.ok(h.notifications.some((n) => n.title.includes('Lock warning')));
  } finally {
    h.cleanup();
  }
});

test('Refused suspend notifies user and leaves settings restored', async () => {
  const h = makeFakeHarness({ dryRun: false, suspendRefused: true });
  try {
    await h.power.arm();
    const td = await h.power.teardown({
      reason: 'finish-and-sleep',
      suspendRequested: true,
      trackedPlayers: ['brave.instance15153'],
      lidIsClosed: false
    });
    assert.equal(td.suspended, false);
    assert.equal(td.suspendRefused, true);
    assert.equal(h.gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.ok(h.notifications.some((n) => n.title.includes('Suspend refused')));
  } finally {
    h.cleanup();
  }
});

test('parseListRecursively fixture check records all lid-close* keys', () => {
  const { parseListRecursively } = require('../src/platform/linux/gsettings');
  const parsed = parseListRecursively(GSETTINGS_FIXTURE);
  assert.equal(parsed['lid-close-ac-action'], "'suspend'");
  assert.equal(parsed['lid-close-battery-action'], "'suspend'");
  assert.equal(parsed['lid-close-suspend-with-external-monitor'], 'false');
});

test('Screensaver sanitizes away-message for Pango and skips update when unlocked', async () => {
  assert.equal(sanitizeAwayMessage('<b>Closed & Chord</b>'), 'b Closed Chord /b');

  let active = false;
  const lockCalls = [];
  const runner = createCommandRunner({
    dryRun: false,
    execFileImpl: (cmd, args, _opts, cb) => {
      if (cmd === 'cinnamon-screensaver-command' && args[0] === '--query') {
        return cb(null, active ? 'The screensaver is active\n' : 'The screensaver is inactive\n', '');
      }
      if (cmd === 'cinnamon-screensaver-command' && args[0] === '--lock') {
        lockCalls.push(args);
        return cb(null, '', '');
      }
      return cb(null, '', '');
    }
  });

  const ss = createScreensaverAdapter({ runner });
  const skipped = await ss.updateLockMessageIfActive('Closed Chord: Audio paused');
  assert.equal(skipped.skipped, true);
  assert.equal(lockCalls.length, 0, 'must not lock an unlocked screen');

  active = true;
  await ss.updateLockMessageIfActive('Closed Chord: Audio paused');
  assert.deepEqual(lockCalls[0], ['--lock', '--away-message', 'Closed Chord: Audio paused']);
});

test('Screensaver monitor emits active-changed on org.cinnamon.ScreenSaver signal', () => {
  let stdoutStream;
  const runner = createCommandRunner({
    dryRun: true,
    spawnImpl: () => {
      const child = new EventEmitter();
      const { PassThrough } = require('node:stream');
      stdoutStream = new PassThrough();
      child.stdout = stdoutStream;
      child.stderr = new PassThrough();
      child.kill = () => {};
      return child;
    }
  });
  const ss = createScreensaverAdapter({ runner });
  const events = [];
  ss.on('active-changed', (evt) => events.push(evt));
  ss.startMonitor();
  stdoutStream.write('/org/cinnamon/ScreenSaver: org.cinnamon.ScreenSaver.ActiveChanged (true,)\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].active, true);
  ss.stopMonitor();
});

test('Live teardown with powerAction=shutdown restores settings, locks, releases inhibitor, then runs systemctl poweroff', async () => {
  const h = makeFakeHarness({ dryRun: false });
  try {
    await h.power.arm();
    const td = await h.power.teardown({
      reason: 'lid-closed-pause-timeout',
      suspendRequested: true,
      powerAction: 'shutdown',
      trackedPlayers: ['brave.instance15153'],
      lidIsClosed: true
    });
    assert.equal(td.suspended, true);
    assert.equal(h.gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(h.gsettingsState['lid-close-battery-action'], "'suspend'");
    assert.equal(fs.existsSync(h.stateFile), false);
    assert.ok(h.executedCommands.some((c) => c.cmd === 'systemctl' && c.args[0] === 'poweroff'));
  } finally {
    h.cleanup();
  }
});

test('Power-saver switches on lid close in live mode, persists original, and restores on lid open or teardown', async () => {
  const hDry = makeFakeHarness({ dryRun: true, initialPowerProfile: 'balanced' });
  try {
    await hDry.power.arm();
    await hDry.power.handleProtectedLidClose({ lock: true, displayOff: true, powerSaver: true });
    assert.equal(hDry.getPowerProfile(), 'balanced', 'dry-run must never call powerprofilesctl set');
    assert.equal(
      hDry.executedCommands.some((c) => c.cmd === 'powerprofilesctl' && c.args[0] === 'set'),
      false
    );
  } finally {
    hDry.cleanup();
  }

  const hLive = makeFakeHarness({ dryRun: false, initialPowerProfile: 'performance' });
  try {
    await hLive.power.arm();
    await hLive.power.handleProtectedLidClose({ lock: true, displayOff: true, powerSaver: true });
    assert.equal(hLive.getPowerProfile(), 'power-saver');
    const saved = JSON.parse(fs.readFileSync(hLive.stateFile, 'utf8'));
    assert.equal(saved.originalPowerProfile, 'performance');

    await hLive.power.handleProtectedLidOpen();
    assert.equal(hLive.getPowerProfile(), 'performance');
    const savedAfterOpen = JSON.parse(fs.readFileSync(hLive.stateFile, 'utf8'));
    assert.equal(savedAfterOpen.originalPowerProfile, null);

    // Closing again and finishing via teardown also restores original profile
    await hLive.power.handleProtectedLidClose({ lock: true, displayOff: true, powerSaver: true });
    assert.equal(hLive.getPowerProfile(), 'power-saver');
    await hLive.power.teardown({
      reason: 'manual-stop',
      suspendRequested: false,
      trackedPlayers: ['brave.instance15153'],
      lidIsClosed: false
    });
    assert.equal(hLive.getPowerProfile(), 'performance');
    assert.equal(fs.existsSync(hLive.stateFile), false);
  } finally {
    hLive.cleanup();
  }

  // Graceful degradation if powerprofilesctl is absent
  const hMissing = makeFakeHarness({ dryRun: false, powerProfileUnavailable: true });
  try {
    await hMissing.power.arm();
    const res = await hMissing.power.handleProtectedLidClose({ lock: true, displayOff: true, powerSaver: true });
    assert.equal(res.powerProfile.available, false);
    assert.equal(hMissing.power.isArmed(), true);
  } finally {
    hMissing.cleanup();
  }
});

test('reassertDisplayOffIfNeeded activates backoff after 2 consecutive Off polls', async () => {
  const hOff = makeFakeHarness({ dryRun: true, monitorState: 'Off' });
  try {
    const first = await hOff.power.reassertDisplayOffIfNeeded();
    assert.equal(first.skipped, true);
    assert.equal(first.backoffActive, false);
    const second = await hOff.power.reassertDisplayOffIfNeeded();
    assert.equal(second.skipped, true);
    assert.equal(second.backoffActive, true);
    await hOff.power.handleProtectedLidOpen();
    const afterOpen = await hOff.power.reassertDisplayOffIfNeeded();
    assert.equal(afterOpen.backoffActive, false);
  } finally {
    hOff.cleanup();
  }
});

