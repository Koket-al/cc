#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createLogger } = require('../src/core/logger');
const { resolveStatePaths, LID_ACTION_KEYS, SAFE_LID_ACTION } = require('../src/core/defaults');
const { createPlatform } = require('../src/platform');

function pad(str, len) {
  const s = String(str);
  return s.length >= len ? s : s + ' '.repeat(len - s.length);
}

async function runDoctor() {
  const logger = createLogger({ level: 'error', writeToFile: false });
  const platform = createPlatform({ dryRun: true, logger });
  const { runner, gsettings, hwmon, upower, logind, mpris, powerprofile } = platform;

  const checks = [];
  function record(name, status, detail) {
    checks.push({ name, status, detail });
  }

  // 1. Node.js
  const major = Number(process.versions.node.split('.')[0]);
  record(
    'Node.js',
    major >= 20 ? 'PASS' : 'FAIL',
    `v${process.versions.node} (${process.execPath})`
  );

  // 2. Desktop / X11 session
  const desktop = process.env.XDG_CURRENT_DESKTOP || 'unknown';
  const sessionType = process.env.XDG_SESSION_TYPE || 'unknown';
  const display = process.env.DISPLAY || 'unset';
  record(
    'Desktop Session',
    desktop.toLowerCase().includes('cinnamon') && sessionType === 'x11' ? 'PASS' : 'WARN',
    `desktop=${desktop}, session=${sessionType}, DISPLAY=${display}`
  );

  // 3. CLI binaries & versions
  const playerctlVer = await runner.exec('playerctl', ['--version'], { mutating: false });
  record(
    'playerctl',
    playerctlVer.ok ? 'PASS' : 'FAIL',
    playerctlVer.ok ? playerctlVer.stdout.trim() : (playerctlVer.stderr || 'missing')
  );

  const upowerVer = await runner.exec('upower', ['--version'], { mutating: false });
  record(
    'upower CLI',
    upowerVer.ok ? 'PASS' : 'FAIL',
    upowerVer.ok ? upowerVer.stdout.trim().split('\n')[0] : 'missing'
  );

  const xsetQ = await runner.exec('xset', ['q'], { mutating: false });
  const dpmsEnabled = /DPMS is Enabled/i.test(xsetQ.stdout);
  record(
    'xset / DPMS',
    xsetQ.ok ? (dpmsEnabled ? 'PASS' : 'WARN') : 'FAIL',
    xsetQ.ok ? (dpmsEnabled ? 'DPMS is Enabled' : 'xset ok, DPMS disabled') : 'xset missing/failed'
  );

  const ssQuery = await runner.exec('cinnamon-screensaver-command', ['--query'], { mutating: false });
  record(
    'cinnamon-screensaver',
    ssQuery.ok ? 'PASS' : 'FAIL',
    ssQuery.ok ? ssQuery.stdout.trim() : (ssQuery.stderr || 'missing')
  );

  const inhibitList = await runner.exec('systemd-inhibit', ['--list'], { mutating: false });
  const hasCsdLid = /csd-power.*handle-lid-switch/i.test(inhibitList.stdout);
  record(
    'systemd-inhibit',
    inhibitList.ok ? 'PASS' : 'FAIL',
    inhibitList.ok
      ? `ok (csd-power handle-lid-switch=${hasCsdLid ? 'active' : 'not found'})`
      : 'missing'
  );

  const profSnap = await powerprofile.getProfile();
  record(
    'Power profile CLI',
    profSnap.available ? 'PASS' : 'WARN',
    profSnap.available
      ? `powerprofilesctl active=${profSnap.profile}`
      : (profSnap.error || 'powerprofilesctl unavailable (power-saver toggle skipped)')
  );

  const gdbusCheck = await runner.exec('which', ['gdbus'], { mutating: false });
  const dbusMonCheck = await runner.exec('which', ['dbus-monitor'], { mutating: false });
  const notifyCheck = await runner.exec('notify-send', ['--version'], { mutating: false });
  record(
    'D-Bus & notify tools',
    gdbusCheck.ok && dbusMonCheck.ok ? 'PASS' : 'FAIL',
    `gdbus=${gdbusCheck.ok ? 'ok' : 'missing'}, dbus-monitor=${dbusMonCheck.ok ? 'ok' : 'missing'}, notify-send=${notifyCheck.ok ? 'ok' : 'missing'}`
  );

  // 4. GSettings lid-close keys & allowed values
  try {
    const lidKeys = await gsettings.listLidCloseKeys();
    const ranges = {};
    let safeValueAllowed = true;
    for (const k of LID_ACTION_KEYS) {
      const r = await gsettings.getRange(k);
      ranges[k] = r;
      if (!r.values.includes(`'${SAFE_LID_ACTION}'`)) {
        safeValueAllowed = false;
      }
    }
    const summary = Object.entries(lidKeys)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    record(
      'GSettings power keys',
      Object.keys(lidKeys).length >= 2 && safeValueAllowed ? 'PASS' : 'FAIL',
      `${summary} ('${SAFE_LID_ACTION}' allowed=${safeValueAllowed})`
    );
  } catch (err) {
    record('GSettings power keys', 'FAIL', err.message);
  }

  // 5. UPower & logind D-Bus snapshots
  const upowerSnap = await upower.readSnapshot();
  record(
    'UPower D-Bus',
    upowerSnap.available && upowerSnap.source === 'upower' ? 'PASS' : 'WARN',
    upowerSnap.available
      ? `source=${upowerSnap.source}, lidPresent=${upowerSnap.lidIsPresent}, lidClosed=${upowerSnap.lidIsClosed}, onBattery=${upowerSnap.onBattery}, battery=${upowerSnap.percentage}%`
      : (upowerSnap.error || 'unavailable')
  );

  const logindSnap = await logind.getLidClosed();
  record(
    'logind D-Bus',
    logindSnap.ok ? 'PASS' : 'FAIL',
    logindSnap.ok ? `LidClosed=${logindSnap.lidClosed}` : (logindSnap.error || 'unavailable')
  );

  // 6. CPU temperature sensor
  const temp = hwmon.readTemperature();
  record(
    'CPU temp sensor',
    temp.available ? 'PASS' : 'WARN',
    temp.available ? `${temp.celsius.toFixed(1)} °C via ${temp.source}` : 'No sensor found (will degrade gracefully)'
  );

  // 7. Active MPRIS players
  const players = await mpris.refreshPlayers();
  record(
    'MPRIS players',
    'PASS',
    players.length > 0
      ? players.map((p) => `${p.id} [${p.status}] "${p.title || '(no title)'}"`).join('; ')
      : 'None currently running (ok)'
  );

  // 8. Cinnamon tray support & AppArmor userns
  const appletsRes = await runner.exec('gsettings', ['get', 'org.cinnamon', 'enabled-applets'], { mutating: false });
  const hasSystray = /systray@cinnamon\.org|xapp-status@cinnamon\.org/.test(appletsRes.stdout);
  record(
    'Cinnamon tray applet',
    appletsRes.ok && hasSystray ? 'PASS' : 'WARN',
    hasSystray ? 'systray applet enabled on Cinnamon panel' : 'No systray applet found in org.cinnamon enabled-applets'
  );

  let usernsText = 'unknown';
  let usernsOk = true;
  try {
    usernsText = fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim();
    usernsOk = usernsText === '0';
  } catch {
    usernsText = 'not present';
  }
  record(
    'AppArmor userns',
    usernsOk ? 'PASS' : 'WARN',
    `apparmor_restrict_unprivileged_userns=${usernsText}`
  );

  // 9. Local Electron binary & recovery state check
  const electronBin = path.resolve(__dirname, '..', 'node_modules', '.bin', 'electron');
  record(
    'Electron binary',
    fs.existsSync(electronBin) ? 'PASS' : 'WARN',
    fs.existsSync(electronBin) ? electronBin : 'Not installed in node_modules yet (expected until Phase 3)'
  );

  const statePaths = resolveStatePaths();
  const hasStaleState = fs.existsSync(statePaths.originalSettingsFile);
  record(
    'Recovery state file',
    hasStaleState ? 'WARN' : 'PASS',
    hasStaleState
      ? `Found leftover ${statePaths.originalSettingsFile}`
      : 'Clean (no leftover original-settings.json)'
  );

  // Print table
  console.log('\nClosed Chord — System Doctor (read-only)\n');
  console.log(`${pad('Check', 24)} ${pad('Status', 8)} Details`);
  console.log(`${'-'.repeat(24)} ${'-'.repeat(8)} ${'-'.repeat(56)}`);
  for (const c of checks) {
    console.log(`${pad(c.name, 24)} ${pad(c.status, 8)} ${c.detail}`);
  }

  const failures = checks.filter((c) => c.status === 'FAIL');
  console.log(`\nSummary: ${checks.length - failures.length}/${checks.length} passed/warn, ${failures.length} failed.\n`);
  process.exitCode = failures.length > 0 ? 1 : 0;
}

runDoctor().catch((err) => {
  console.error('Doctor error:', err);
  process.exitCode = 1;
});
