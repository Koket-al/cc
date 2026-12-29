'use strict';

const { EventEmitter } = require('node:events');

/**
 * Pure threshold evaluator for battery status.
 * On AC power, no warning or critical condition is ever raised.
 *
 * @param {{ onBattery: boolean|null, batteryPresent: boolean, percentage: number|null }} snapshot
 * @param {{ batteryWarningPct: number, batteryCriticalPct: number }} thresholds
 * @returns {'normal'|'warning'|'critical'}
 */
function evaluateBatteryLevel(snapshot, thresholds) {
  if (!snapshot || snapshot.onBattery !== true || !snapshot.batteryPresent) {
    return 'normal';
  }
  if (typeof snapshot.percentage !== 'number' || !Number.isFinite(snapshot.percentage)) {
    return 'normal';
  }
  if (snapshot.percentage <= thresholds.batteryCriticalPct) {
    return 'critical';
  }
  if (snapshot.percentage <= thresholds.batteryWarningPct) {
    return 'warning';
  }
  return 'normal';
}

/**
 * Battery monitoring service with two-consecutive-sample critical confirmation
 * and warning notification cooldown tracking.
 *
 * @param {{
 *   upower: { on: Function, off: Function, start: Function, getSnapshot: Function, refresh: Function },
 *   getSettings: () => { batteryWarningPct: number, batteryCriticalPct: number },
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   warningCooldownMs?: number
 * }} options
 */
function createBatteryService({
  upower,
  getSettings,
  logger,
  warningCooldownMs = 10 * 60 * 1000
}) {
  const emitter = new EventEmitter();
  let current = {
    available: false,
    onBattery: null,
    batteryPresent: false,
    percentage: null,
    state: 'unknown',
    level: 'normal'
  };
  let consecutiveCriticalSamples = 0;
  let lastWarningAt = 0;

  function evaluateSnapshot(snap, { countCriticalSample = false } = {}) {
    if (!snap) return current;
    const settings = getSettings();
    const level = evaluateBatteryLevel(snap, settings);

    current = {
      available: Boolean(snap.available),
      source: snap.source || 'unknown',
      onBattery: snap.onBattery,
      batteryPresent: Boolean(snap.batteryPresent),
      percentage: snap.percentage,
      state: snap.state || 'unknown',
      level
    };

    emitter.emit('update', { ...current });

    if (level === 'warning') {
      consecutiveCriticalSamples = 0;
      const now = Date.now();
      if (now - lastWarningAt >= warningCooldownMs) {
        lastWarningAt = now;
        emitter.emit('warning', { ...current });
      }
    } else if (level === 'critical') {
      if (countCriticalSample) {
        consecutiveCriticalSamples += 1;
        logger?.warn('Critical battery sample observed', {
          percentage: current.percentage,
          consecutive: consecutiveCriticalSamples
        });
        if (consecutiveCriticalSamples >= 2) {
          emitter.emit('critical', { ...current });
        }
      }
    } else {
      consecutiveCriticalSamples = 0;
    }

    return { ...current };
  }

  function onPower(snap) {
    // Signal updates update UI immediately; two-sample critical verification runs on sampleTick()
    evaluateSnapshot(snap, { countCriticalSample: false });
  }

  async function start() {
    upower.on('power', onPower);
    const snap = upower.getSnapshot() || await upower.start();
    return evaluateSnapshot(snap, { countCriticalSample: false });
  }

  function stop() {
    upower.off('power', onPower);
    consecutiveCriticalSamples = 0;
  }

  /**
   * Called on the 5-second safety sampling loop while Listening/Grace is active.
   * Reuses the signal-driven UPower snapshot to avoid spawning `gdbus` every 5s,
   * refreshing via D-Bus only to confirm a critical battery reading or recover
   * from an unavailable snapshot.
   */
  async function sampleTick() {
    let snap = upower.getSnapshot();
    const settings = getSettings();
    const needsLiveConfirm =
      !snap ||
      !snap.available ||
      (snap.onBattery === true &&
        typeof snap.percentage === 'number' &&
        snap.percentage <= settings.batteryCriticalPct);

    if (needsLiveConfirm) {
      snap = await upower.refresh();
    }
    return evaluateSnapshot(snap, { countCriticalSample: true });
  }

  function resetCounters() {
    consecutiveCriticalSamples = 0;
    lastWarningAt = 0;
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop,
    sampleTick,
    resetCounters,
    evaluateSnapshot,
    getSnapshot: () => ({ ...current })
  };
}

module.exports = {
  evaluateBatteryLevel,
  createBatteryService
};

