'use strict';

const { EventEmitter } = require('node:events');

/**
 * Pure threshold evaluator for CPU temperature.
 * Applies tighter thresholds when the laptop lid is closed.
 *
 * @param {number|null} celsius
 * @param {boolean} lidIsClosed
 * @param {{ tempOpenWarningC: number, tempOpenCriticalC: number, tempClosedWarningC: number, tempClosedCriticalC: number }} settings
 * @returns {'normal'|'warning'|'critical'|'unavailable'}
 */
function evaluateTemperatureLevel(celsius, lidIsClosed, settings) {
  if (typeof celsius !== 'number' || !Number.isFinite(celsius)) {
    return 'unavailable';
  }
  const warningC = lidIsClosed ? settings.tempClosedWarningC : settings.tempOpenWarningC;
  const criticalC = lidIsClosed ? settings.tempClosedCriticalC : settings.tempOpenCriticalC;

  if (celsius >= criticalC) {
    return 'critical';
  }
  if (celsius >= warningC) {
    return 'warning';
  }
  return 'normal';
}

/**
 * CPU temperature monitoring service with separate open/closed-lid thresholds,
 * two-consecutive-sample critical confirmation, and graceful missing-sensor handling.
 *
 * @param {{
 *   hwmon: { readTemperature: Function },
 *   getSettings: () => any,
 *   isLidClosed: () => boolean,
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   warningCooldownMs?: number
 * }} options
 */
function createTemperatureService({
  hwmon,
  getSettings,
  isLidClosed,
  logger,
  warningCooldownMs = 10 * 60 * 1000
}) {
  const emitter = new EventEmitter();
  let timer = null;
  let consecutiveCriticalSamples = 0;
  let lastWarningAt = 0;
  let reportedUnavailable = false;

  let current = {
    available: false,
    celsius: null,
    source: null,
    level: 'unavailable'
  };

  function sampleOnce({ countCriticalSample = false } = {}) {
    const reading = hwmon.readTemperature();
    const lidClosed = Boolean(isLidClosed());
    const settings = getSettings();

    if (!reading.available) {
      consecutiveCriticalSamples = 0;
      current = {
        available: false,
        celsius: null,
        source: null,
        level: 'unavailable'
      };
      if (!reportedUnavailable) {
        reportedUnavailable = true;
        logger?.warn('No CPU temperature sensor detected');
        emitter.emit('degraded', { reason: 'CPU temperature sensor unavailable' });
      }
      emitter.emit('update', { ...current });
      return { ...current };
    }

    reportedUnavailable = false;
    const rounded = Math.round(reading.celsius * 10) / 10;
    const level = evaluateTemperatureLevel(rounded, lidClosed, settings);
    current = {
      available: true,
      celsius: rounded,
      source: reading.source,
      level,
      lidIsClosed: lidClosed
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
        logger?.warn('Critical CPU temperature sample observed', {
          celsius: current.celsius,
          lidClosed,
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

  /**
   * Start periodic sampling (used only while Listening/Grace is active or UI is visible).
   * @param {number} [intervalMs]
   */
  function startPolling(intervalMs) {
    const ms = intervalMs ?? getSettings().sampleIntervalMs ?? 5000;
    if (timer) return;
    sampleOnce({ countCriticalSample: true });
    timer = setInterval(() => {
      sampleOnce({ countCriticalSample: true });
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stopPolling() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    consecutiveCriticalSamples = 0;
  }

  function resetCounters() {
    consecutiveCriticalSamples = 0;
    lastWarningAt = 0;
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    sampleOnce,
    startPolling,
    stopPolling,
    resetCounters,
    getSnapshot: () => ({ ...current })
  };
}

module.exports = {
  evaluateTemperatureLevel,
  createTemperatureService
};

