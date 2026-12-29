'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCommandRunner } = require('../src/platform/linux/exec');
const { createGSettingsAdapter } = require('../src/platform/linux/gsettings');
const { createPowerProfileAdapter } = require('../src/platform/linux/powerprofile');
const { createScreensaverAdapter } = require('../src/platform/linux/screensaver');
const { createSuspendAdapter } = require('../src/platform/linux/suspend');
const { createRecoveryManager } = require('../src/platform/linux/recovery');

test('Original settings persist atomically and delete ONLY after verified restore', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rec-'));
  const stateFile = path.join(tmpDir, 'original-settings.json');
  const gsettingsState = {
    'lid-close-ac-action': "'nothing'",
    'lid-close-battery-action': "'nothing'",
    'lid-close-suspend-with-external-monitor': 'false'
  };
  let failSet = true;

  const runner = createCommandRunner({
    dryRun: false,
    execFileImpl: (cmd, args, _opts, cb) => {
      if (cmd === 'gsettings') {
        const [sub, , key, val] = args;
        if (sub === 'get') return cb(null, `${gsettingsState[key]}\n`, '');
        if (sub === 'set') {
          if (!failSet) gsettingsState[key] = val;
          return cb(null, '', '');
        }
      }
      return cb(null, '', '');
    }
  });

  try {
    const gsettings = createGSettingsAdapter({ runner });
    const recovery = createRecoveryManager({ gsettings, stateFile });

    recovery.saveOriginals({
      keys: {
        'lid-close-ac-action': "'suspend'",
        'lid-close-battery-action': "'suspend'",
        'lid-close-suspend-with-external-monitor': 'false'
      },
      modifiedKeys: ['lid-close-ac-action', 'lid-close-battery-action']
    });

    assert.equal(fs.existsSync(stateFile), true);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.pid, process.pid);
    assert.equal(saved.keys['lid-close-ac-action'], "'suspend'");

    // When read-back fails, original-settings.json MUST NOT be deleted
    const failedRes = await recovery.restoreAndVerify({ dryRun: false });
    assert.equal(failedRes.ok, false);
    assert.equal(fs.existsSync(stateFile), true, 'must keep stateFile if restore verification failed');

    // When restore succeeds and verifies byte-for-byte, stateFile is removed
    failSet = false;
    const okRes = await recovery.restoreAndVerify({ dryRun: false });
    assert.equal(okRes.ok, true);
    assert.equal(gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(gsettingsState['lid-close-battery-action'], "'suspend'");
    assert.equal(fs.existsSync(stateFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Crash recovery on next launch restores settings AND locks+suspends if lid is closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-crash-'));
  const stateFile = path.join(tmpDir, 'original-settings.json');
  const gsettingsState = {
    'lid-close-ac-action': "'nothing'",
    'lid-close-battery-action': "'nothing'"
  };
  let powerProfileState = 'power-saver';
  const calls = [];

  const runner = createCommandRunner({
    dryRun: false,
    execFileImpl: (cmd, args, _opts, cb) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'gsettings') {
        const [sub, , key, val] = args;
        if (sub === 'get') return cb(null, `${gsettingsState[key]}\n`, '');
        if (sub === 'set') {
          gsettingsState[key] = val;
          return cb(null, '', '');
        }
      }
      if (cmd === 'powerprofilesctl' && args[0] === 'set') {
        powerProfileState = args[1];
        return cb(null, '', '');
      }
      if (cmd === 'cinnamon-screensaver-command' && args[0] === '--query') {
        return cb(null, 'The screensaver is active\n', '');
      }
      return cb(null, '', '');
    }
  });

  try {
    // Simulate crash leftover file from dead PID
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        pid: 999999,
        timestamp: new Date().toISOString(),
        schema: 'org.cinnamon.settings-daemon.plugins.power',
        keys: {
          'lid-close-ac-action': "'suspend'",
          'lid-close-battery-action': "'suspend'"
        },
        modifiedKeys: ['lid-close-ac-action', 'lid-close-battery-action'],
        originalPowerProfile: 'balanced'
      }),
      'utf8'
    );

    const gsettings = createGSettingsAdapter({ runner });
    const recovery = createRecoveryManager({
      gsettings,
      powerprofile: createPowerProfileAdapter({ runner }),
      upower: { readSnapshot: async () => ({ lidIsClosed: true }) },
      screensaver: createScreensaverAdapter({ runner }),
      suspend: createSuspendAdapter({ runner }),
      stateFile
    });

    const res = await recovery.restoreAndVerify({
      dryRun: false,
      handleClosedLidOnRecovery: true
    });
    assert.equal(res.ok, true);
    assert.equal(gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(gsettingsState['lid-close-battery-action'], "'suspend'");
    assert.equal(powerProfileState, 'balanced');
    assert.equal(fs.existsSync(stateFile), false);
    assert.ok(calls.some((c) => c === 'cinnamon-screensaver-command --lock'));
    assert.ok(calls.some((c) => c === 'systemctl suspend'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

