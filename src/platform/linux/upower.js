'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { gdbusCall, createGdbusMonitor } = require('./gdbus');
const { parseIntSafe } = require('../../utils/sanitize');

const UPOWER_DEST = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const DISPLAY_DEVICE_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';

// UPower Device State enum:
// 0=Unknown, 1=Charging, 2=Discharging, 3=Empty, 4=Fully charged, 5=Pending charge, 6=Pending discharge
const UPOWER_STATE_NAMES = {
  0: 'unknown',
  1: 'charging',
  2: 'discharging',
  3: 'empty',
  4: 'fully-charged',
  5: 'pending-charge',
  6: 'pending-discharge'
};

/**
 * Normalize UPower daemon + DisplayDevice properties into a clean snapshot.
 * @param {Record<string, any>} daemonProps
 * @param {Record<string, any>} deviceProps
 */
function normalizeUPowerSnapshot(daemonProps = {}, deviceProps = {}) {
  const onBattery = Boolean(daemonProps.OnBattery);
  const lidIsClosed = Boolean(daemonProps.LidIsClosed);
  const lidIsPresent = daemonProps.LidIsPresent !== undefined ? Boolean(daemonProps.LidIsPresent) : true;
  const batteryPresent = deviceProps.IsPresent !== undefined ? Boolean(deviceProps.IsPresent) : false;
  const percentage = typeof deviceProps.Percentage === 'number'
    ? Math.round(deviceProps.Percentage * 10) / 10
    : null;
  const stateCode = typeof deviceProps.State === 'number' ? deviceProps.State : 0;

  return {
    available: true,
    source: 'upower',
    onBattery,
    lidIsClosed,
    lidIsPresent,
    batteryPresent,
    percentage,
    stateCode,
    state: UPOWER_STATE_NAMES[stateCode] || 'unknown',
    timeToEmptySec: typeof deviceProps.TimeToEmpty === 'number' ? deviceProps.TimeToEmpty : 0,
    timeToFullSec: typeof deviceProps.TimeToFull === 'number' ? deviceProps.TimeToFull : 0,
    warningLevel: typeof deviceProps.WarningLevel === 'number' ? deviceProps.WarningLevel : 0
  };
}

/**
 * Fallback battery/AC reader via `/sys/class/power_supply` if UPower fails.
 * @param {{ fsImpl?: typeof fs, powerSupplyRoot?: string }} [options]
 */
function readSysfsPowerSupply(options = {}) {
  const fsImpl = options.fsImpl || fs;
  const root = options.powerSupplyRoot || '/sys/class/power_supply';

  function readText(p) {
    try {
      return fsImpl.readFileSync(p, 'utf8').trim();
    } catch {
      return null;
    }
  }

  let entries = [];
  try {
    entries = fsImpl.readdirSync(root).sort();
  } catch {
    return null;
  }

  let acOnline = null;
  let battery = null;

  for (const entry of entries) {
    const dir = path.join(root, entry);
    const type = readText(path.join(dir, 'type'));
    if (type === 'Mains') {
      const online = parseIntSafe(readText(path.join(dir, 'online')));
      if (online !== null) {
        acOnline = acOnline === true || online === 1;
      }
    } else if (type === 'Battery' && !battery) {
      const cap = parseIntSafe(readText(path.join(dir, 'capacity')));
      const status = (readText(path.join(dir, 'status')) || 'unknown').toLowerCase();
      battery = {
        percentage: cap,
        state: status === 'full' ? 'fully-charged' : status
      };
    }
  }

  if (acOnline === null && !battery) {
    return null;
  }

  return {
    available: true,
    source: 'sysfs',
    onBattery: acOnline === false || battery?.state === 'discharging',
    lidIsClosed: null,
    lidIsPresent: null,
    batteryPresent: Boolean(battery),
    percentage: battery?.percentage ?? null,
    stateCode: 0,
    state: battery?.state ?? 'unknown',
    timeToEmptySec: 0,
    timeToFullSec: 0,
    warningLevel: 0
  };
}

/**
 * Event-driven UPower adapter using `gdbus call` for authoritative snapshots
 * and `gdbus monitor` for zero-polling change notifications.
 *
 * @param {{
 *   runner: { exec: Function, spawnLongRunning: Function },
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   fsImpl?: typeof fs,
 *   powerSupplyRoot?: string
 * }} options
 */
function createUPowerAdapter({ runner, logger, fsImpl, powerSupplyRoot }) {
  const emitter = new EventEmitter();
  const monitor = createGdbusMonitor({
    runner,
    bus: 'system',
    dest: UPOWER_DEST
  });

  let current = null;
  let started = false;
  let refreshTimer = null;
  let activeRefreshPromise = null;
  let pendingRefresh = false;

  async function readSnapshot() {
    const [daemonRes, deviceRes] = await Promise.all([
      gdbusCall({
        runner,
        bus: 'system',
        dest: UPOWER_DEST,
        objectPath: UPOWER_PATH,
        method: 'org.freedesktop.DBus.Properties.GetAll',
        args: [UPOWER_DEST]
      }),
      gdbusCall({
        runner,
        bus: 'system',
        dest: UPOWER_DEST,
        objectPath: DISPLAY_DEVICE_PATH,
        method: 'org.freedesktop.DBus.Properties.GetAll',
        args: ['org.freedesktop.UPower.Device']
      })
    ]);

    if (daemonRes.ok && daemonRes.value && typeof daemonRes.value === 'object') {
      const deviceProps = (deviceRes.ok && deviceRes.value && typeof deviceRes.value === 'object')
        ? deviceRes.value
        : {};
      return normalizeUPowerSnapshot(daemonRes.value, deviceProps);
    }

    const fallback = readSysfsPowerSupply({ fsImpl, powerSupplyRoot });
    if (fallback) {
      logger?.warn('UPower D-Bus query failed; falling back to sysfs power_supply');
      return fallback;
    }

    return {
      available: false,
      source: 'none',
      onBattery: null,
      lidIsClosed: null,
      lidIsPresent: null,
      batteryPresent: false,
      percentage: null,
      stateCode: 0,
      state: 'unknown',
      timeToEmptySec: 0,
      timeToFullSec: 0,
      warningLevel: 0,
      error: daemonRes.stderr || daemonRes.error?.message || 'UPower unavailable'
    };
  }

  async function refresh() {
    if (activeRefreshPromise) {
      pendingRefresh = true;
      return activeRefreshPromise;
    }
    activeRefreshPromise = (async () => {
      try {
        const next = await readSnapshot();
        const prev = current;
        current = next;

        if (!prev || prev.lidIsClosed !== next.lidIsClosed) {
          emitter.emit('lid', {
            lidIsClosed: next.lidIsClosed,
            lidIsPresent: next.lidIsPresent,
            source: next.source
          });
        }
        if (
          !prev ||
          prev.onBattery !== next.onBattery ||
          prev.percentage !== next.percentage ||
          prev.state !== next.state
        ) {
          emitter.emit('power', next);
        }
        emitter.emit('update', next);
        return next;
      } catch (err) {
        logger?.error('UPower refresh failed', { error: err.message });
        emitter.emit('error', err);
        return current;
      } finally {
        activeRefreshPromise = null;
        if (pendingRefresh) {
          pendingRefresh = false;
          setImmediate(() => {
            refresh().catch(() => {});
          });
        }
      }
    })();
    return activeRefreshPromise;
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh().catch(() => {});
    }, 40);
  }

  monitor.on('signal', (sig) => {
    if (sig.signalName === 'PropertiesChanged') {
      scheduleRefresh();
    }
  });

  monitor.on('error', (err) => {
    logger?.warn('UPower monitor error', { error: err.message });
    emitter.emit('degraded', { reason: err.message });
  });

  monitor.on('exit', (info) => {
    if (started) {
      logger?.warn('UPower monitor exited unexpectedly', info);
      emitter.emit('degraded', { reason: `UPower monitor exited (${info.code ?? info.signal})` });
    }
  });

  async function start() {
    if (started) {
      return current || refresh();
    }
    started = true;
    monitor.start();
    return refresh();
  }

  function stop() {
    started = false;
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    monitor.stop();
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop,
    refresh,
    readSnapshot,
    getSnapshot: () => current
  };
}

module.exports = {
  normalizeUPowerSnapshot,
  readSysfsPowerSupply,
  createUPowerAdapter
};
