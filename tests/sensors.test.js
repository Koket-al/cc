'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { DEFAULT_SETTINGS } = require('../src/core/defaults');
const { createHwmonReader } = require('../src/platform/linux/hwmon');
const { createBatteryService } = require('../src/services/battery');
const { createTemperatureService } = require('../src/services/temperature');

test('Battery thresholds enforce AC immunity, warning cooldown, and 2-sample critical rule', async () => {
  let currentSnap = {
    available: true,
    source: 'upower',
    onBattery: false,
    batteryPresent: true,
    percentage: 5,
    state: 'charging'
  };
  const upower = Object.assign(new EventEmitter(), {
    start: async () => currentSnap,
    getSnapshot: () => currentSnap,
    refresh: async () => currentSnap
  });

  const svc = createBatteryService({
    upower,
    getSettings: () => DEFAULT_SETTINGS,
    warningCooldownMs: 600000
  });

  const warnings = [];
  const criticals = [];
  svc.on('warning', (w) => warnings.push(w));
  svc.on('critical', (c) => criticals.push(c));

  await svc.start();
  // On AC at 5%: NO warning and NO critical
  await svc.sampleTick();
  await svc.sampleTick();
  assert.equal(warnings.length, 0);
  assert.equal(criticals.length, 0);

  // Switch to battery at 18% -> warning (once within cooldown)
  currentSnap = { ...currentSnap, onBattery: true, state: 'discharging', percentage: 18 };
  await svc.sampleTick();
  await svc.sampleTick();
  assert.equal(warnings.length, 1);
  assert.equal(criticals.length, 0);

  // Drop to 9% (single sample glitch) then recover to 15% -> no critical
  currentSnap = { ...currentSnap, percentage: 9 };
  await svc.sampleTick();
  assert.equal(criticals.length, 0);

  currentSnap = { ...currentSnap, percentage: 15 };
  await svc.sampleTick();
  assert.equal(criticals.length, 0);

  // Two consecutive critical samples at 9% -> triggers critical
  currentSnap = { ...currentSnap, percentage: 9 };
  await svc.sampleTick();
  assert.equal(criticals.length, 0);
  await svc.sampleTick();
  assert.equal(criticals.length, 1);
});

test('Temperature enforces open vs closed thresholds, 2-sample critical rule, and missing sensor graceful mode', () => {
  let tempC = 76;
  let lidClosed = false;
  const hwmon = {
    readTemperature: () => (tempC === null ? { available: false, celsius: null, source: null } : {
      available: true,
      celsius: tempC,
      source: 'hwmon:coretemp:Package id 0'
    })
  };

  const svc = createTemperatureService({
    hwmon,
    getSettings: () => DEFAULT_SETTINGS,
    isLidClosed: () => lidClosed
  });

  const warnings = [];
  const criticals = [];
  const degraded = [];
  svc.on('warning', (w) => warnings.push(w));
  svc.on('critical', (c) => criticals.push(c));
  svc.on('degraded', (d) => degraded.push(d));

  // Open lid at 76C -> normal (open warn=80)
  assert.equal(svc.sampleOnce({ countCriticalSample: true }).level, 'normal');
  assert.equal(warnings.length, 0);

  // Close lid at 76C -> warning (closed warn=75)
  lidClosed = true;
  assert.equal(svc.sampleOnce({ countCriticalSample: true }).level, 'warning');
  assert.equal(warnings.length, 1);

  // Closed lid at 86C -> requires 2 consecutive samples
  tempC = 86;
  svc.sampleOnce({ countCriticalSample: true });
  assert.equal(criticals.length, 0);
  svc.sampleOnce({ countCriticalSample: true });
  assert.equal(criticals.length, 1);

  // Missing sensor degrades gracefully without throwing
  tempC = null;
  const missing = svc.sampleOnce({ countCriticalSample: true });
  assert.equal(missing.available, false);
  assert.equal(missing.level, 'unavailable');
  assert.equal(degraded.length, 1);
});

test('hwmon reader prefers coretemp Package id 0 and falls back to thermal_zone', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hwmon-'));
  try {
    const hwmonRoot = path.join(tmpDir, 'hwmon');
    const thermalRoot = path.join(tmpDir, 'thermal');
    fs.mkdirSync(path.join(hwmonRoot, 'hwmon0'), { recursive: true });
    fs.mkdirSync(path.join(thermalRoot, 'thermal_zone0'), { recursive: true });

    fs.writeFileSync(path.join(hwmonRoot, 'hwmon0', 'name'), 'coretemp\n');
    fs.writeFileSync(path.join(hwmonRoot, 'hwmon0', 'temp1_label'), 'Core 0\n');
    fs.writeFileSync(path.join(hwmonRoot, 'hwmon0', 'temp1_input'), '55000\n');
    fs.writeFileSync(path.join(hwmonRoot, 'hwmon0', 'temp2_label'), 'Package id 0\n');
    fs.writeFileSync(path.join(hwmonRoot, 'hwmon0', 'temp2_input'), '61000\n');

    fs.writeFileSync(path.join(thermalRoot, 'thermal_zone0', 'type'), 'x86_pkg_temp\n');
    fs.writeFileSync(path.join(thermalRoot, 'thermal_zone0', 'temp'), '59000\n');

    const reader1 = createHwmonReader({ hwmonRoot, thermalRoot });
    const res1 = reader1.readTemperature();
    assert.equal(res1.available, true);
    assert.equal(res1.celsius, 61);
    assert.equal(res1.source, 'hwmon:coretemp:Package id 0');

    // Remove hwmon -> falls back to thermal_zone
    fs.rmSync(hwmonRoot, { recursive: true, force: true });
    const res2 = reader1.readTemperature();
    assert.equal(res2.available, true);
    assert.equal(res2.celsius, 59);
    assert.match(res2.source, /^thermal:x86_pkg_temp/);

    // Remove thermal -> unavailable
    fs.rmSync(thermalRoot, { recursive: true, force: true });
    const res3 = reader1.readTemperature();
    assert.equal(res3.available, false);
    assert.equal(res3.celsius, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

