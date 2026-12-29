'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizeSettingsPatch } = require('../src/main/ipc');
const { normalizeSettings, createSettingsStore } = require('../src/core/settings');

test('sanitizeSettingsPatch drops unknown keys and rejects non-objects', () => {
  assert.throws(() => sanitizeSettingsPatch(null), TypeError);
  assert.throws(() => sanitizeSettingsPatch(['bad']), TypeError);

  const patch = sanitizeSettingsPatch({
    autoActivate: false,
    idleTimeoutMinutes: 25,
    execCommand: 'rm -rf /',
    __proto__: { admin: true }
  });

  assert.deepEqual(patch, {
    autoActivate: false,
    idleTimeoutMinutes: 25
  });
});

test('Settings store clamps values, persists JSON, and toggles autostart file cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-set-'));
  try {
    const configPath = path.join(tmpDir, 'settings.json');
    const autostartDir = path.join(tmpDir, 'autostart');
    const store = createSettingsStore({ configPath, autostartDir, execPath: '/usr/bin/closed-chord' });

    const initial = store.load();
    assert.equal(initial.autoActivate, true);
    assert.equal(initial.startAtLogin, false);
    assert.equal(initial.idleTimeoutMinutes, 20);
    assert.equal(initial.lidClosedPauseTimeoutSec, 1200);
    assert.equal(initial.lidClosedPauseAction, 'shutdown');
    assert.equal(initial.powerSaverOnLidClose, true);

    // Check lidClosedPauseTimeoutSec & lidClosedPauseAction validation rules
    assert.equal(normalizeSettings({ lidClosedPauseTimeoutSec: 0 }).lidClosedPauseTimeoutSec, 0);
    assert.equal(normalizeSettings({ lidClosedPauseTimeoutSec: 5 }).lidClosedPauseTimeoutSec, 15);
    assert.equal(normalizeSettings({ lidClosedPauseTimeoutSec: 9000 }).lidClosedPauseTimeoutSec, 3600);
    assert.equal(normalizeSettings({ lidClosedPauseTimeoutSec: 1200 }).lidClosedPauseTimeoutSec, 1200);
    assert.equal(normalizeSettings({ lidClosedPauseAction: 'suspend' }).lidClosedPauseAction, 'suspend');
    assert.equal(normalizeSettings({ lidClosedPauseAction: 'bogus' }).lidClosedPauseAction, 'shutdown');
    assert.equal(normalizeSettings({ powerSaverOnLidClose: false }).powerSaverOnLidClose, false);

    const saved = store.save({
      idleTimeoutMinutes: 9999,
      batteryCriticalPct: 12,
      batteryWarningPct: 10, // must clamp above critical!
      startAtLogin: true,
      ignoredPlayers: ['firefox\x00', 'vlc']
    });

    assert.equal(saved.idleTimeoutMinutes, 240);
    assert.equal(saved.batteryCriticalPct, 12);
    assert.equal(saved.batteryWarningPct, 13);
    assert.deepEqual(saved.ignoredPlayers, ['firefox', 'vlc']);
    assert.equal(fs.existsSync(path.join(autostartDir, 'closed-chord.desktop')), true);

    store.save({ startAtLogin: false });
    assert.equal(fs.existsSync(path.join(autostartDir, 'closed-chord.desktop')), false);

    // Reload from disk verifies persistence
    const normalized = normalizeSettings(JSON.parse(fs.readFileSync(configPath, 'utf8')));
    assert.equal(normalized.idleTimeoutMinutes, 240);
    assert.equal(normalized.startAtLogin, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

