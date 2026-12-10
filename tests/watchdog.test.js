'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateWatchdogTick } = require('../src/platform/linux/watchdog');
const { createCommandRunner } = require('../src/platform/linux/exec');
const { createGSettingsAdapter } = require('../src/platform/linux/gsettings');
const { createRecoveryManager } = require('../src/platform/linux/recovery');

test('Watchdog waits while parent is alive and exits cleanly when state file is removed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-wd1-'));
  const stateFile = path.join(tmpDir, 'original-settings.json');
  try {
    const recovery = {
      hasPendingRecovery: () => fs.existsSync(stateFile),
      restoreAndVerify: async () => ({ ok: true })
    };

    // No state file -> exit-clean
    let res = await evaluateWatchdogTick({
      parentPid: 12345,
      stateFile,
      recovery,
      isPidAliveImpl: () => true
    });
    assert.equal(res.action, 'exit-clean');

    // State file exists and parent alive -> wait
    fs.writeFileSync(stateFile, '{}', 'utf8');
    res = await evaluateWatchdogTick({
      parentPid: 12345,
      stateFile,
      recovery,
      isPidAliveImpl: () => true
    });
    assert.equal(res.action, 'wait');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Watchdog restores settings when parent process disappears (SIGKILL simulation)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-wd2-'));
  const stateFile = path.join(tmpDir, 'original-settings.json');
  const gsettingsState = {
    'lid-close-ac-action': "'nothing'",
    'lid-close-battery-action': "'nothing'"
  };

  const runner = createCommandRunner({
    dryRun: false,
    execFileImpl: (cmd, args, _opts, cb) => {
      if (cmd === 'gsettings') {
        const [sub, , key, val] = args;
        if (sub === 'get') return cb(null, `${gsettingsState[key]}\n`, '');
        if (sub === 'set') {
          gsettingsState[key] = val;
          return cb(null, '', '');
        }
      }
      return cb(null, '', '');
    }
  });

  try {
    const gsettings = createGSettingsAdapter({ runner });
    const recovery = createRecoveryManager({
      gsettings,
      upower: { readSnapshot: async () => ({ lidIsClosed: false }) },
      stateFile
    });

    recovery.saveOriginals({
      keys: {
        'lid-close-ac-action': "'suspend'",
        'lid-close-battery-action': "'suspend'"
      },
      modifiedKeys: ['lid-close-ac-action', 'lid-close-battery-action'],
      pid: 777777
    });

    const tick = await evaluateWatchdogTick({
      parentPid: 777777,
      stateFile,
      recovery,
      dryRun: false,
      isPidAliveImpl: () => false
    });

    assert.equal(tick.action, 'recovered');
    assert.equal(tick.result.ok, true);
    assert.equal(gsettingsState['lid-close-ac-action'], "'suspend'");
    assert.equal(gsettingsState['lid-close-battery-action'], "'suspend'");
    assert.equal(fs.existsSync(stateFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

