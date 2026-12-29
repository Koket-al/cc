'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseIntSafe } = require('../../utils/sanitize');

/**
 * Discover and read CPU temperature from `/sys/class/hwmon` (`coretemp`)
 * first, falling back to `/sys/class/thermal/thermal_zone*`.
 * Pure read-only sysfs access; injectable fs/root paths for unit testing.
 *
 * @param {{ fsImpl?: typeof fs, hwmonRoot?: string, thermalRoot?: string }} [options]
 */
function createHwmonReader(options = {}) {
  const fsImpl = options.fsImpl || fs;
  const hwmonRoot = options.hwmonRoot || '/sys/class/hwmon';
  const thermalRoot = options.thermalRoot || '/sys/class/thermal';
  let cachedSensor = null;

  function readTrimmed(filePath) {
    try {
      return fsImpl.readFileSync(filePath, 'utf8').trim();
    } catch {
      return null;
    }
  }

  function listDirs(rootPath) {
    try {
      return fsImpl.readdirSync(rootPath).sort();
    } catch {
      return [];
    }
  }

  function readCoretempSensor() {
    const dirs = listDirs(hwmonRoot);
    for (const entry of dirs) {
      const base = path.join(hwmonRoot, entry);
      const name = readTrimmed(path.join(base, 'name'));
      if (name !== 'coretemp') continue;

      let files = [];
      try {
        files = fsImpl.readdirSync(base).sort();
      } catch {
        continue;
      }

      const inputs = files.filter((f) => /^temp\d+_input$/.test(f));
      let fallbackReading = null;

      for (const inputFile of inputs) {
        const prefix = inputFile.replace(/_input$/, '');
        const label = readTrimmed(path.join(base, `${prefix}_label`)) || prefix;
        const milliC = parseIntSafe(readTrimmed(path.join(base, inputFile)));
        if (milliC === null) continue;

        const reading = {
          celsius: milliC / 1000,
          source: `hwmon:${name}:${label}`,
          path: path.join(base, inputFile),
          available: true
        };

        if (label === 'Package id 0') {
          return reading;
        }
        if (!fallbackReading || reading.celsius > fallbackReading.celsius) {
          fallbackReading = reading;
        }
      }

      if (fallbackReading) {
        return fallbackReading;
      }
    }
    return null;
  }

  function readThermalZoneFallback() {
    const zones = listDirs(thermalRoot).filter((d) => d.startsWith('thermal_zone'));
    let hottest = null;

    for (const zone of zones) {
      const base = path.join(thermalRoot, zone);
      const type = readTrimmed(path.join(base, 'type')) || zone;
      const milliC = parseIntSafe(readTrimmed(path.join(base, 'temp')));
      if (milliC === null) continue;

      const reading = {
        celsius: milliC / 1000,
        source: `thermal:${type} (${zone})`,
        path: path.join(base, 'temp'),
        available: true
      };

      if (type === 'x86_pkg_temp') {
        return reading;
      }
      if (!hottest || reading.celsius > hottest.celsius) {
        hottest = reading;
      }
    }
    return hottest;
  }

  /**
   * Read the current CPU temperature in °C. Never throws; returns
   * `{ available: false, celsius: null, source: null }` when no sensor exists.
   * @returns {{ available: boolean, celsius: number|null, source: string|null, path: string|null }}
   */
  function readTemperature() {
    if (cachedSensor) {
      const milliC = parseIntSafe(readTrimmed(cachedSensor.path));
      if (milliC !== null) {
        return {
          available: true,
          celsius: milliC / 1000,
          source: cachedSensor.source,
          path: cachedSensor.path
        };
      }
      cachedSensor = null;
    }

    const coretemp = readCoretempSensor();
    if (coretemp) {
      cachedSensor = { path: coretemp.path, source: coretemp.source };
      return coretemp;
    }
    const thermal = readThermalZoneFallback();
    if (thermal) {
      cachedSensor = { path: thermal.path, source: thermal.source };
      return thermal;
    }
    return {
      available: false,
      celsius: null,
      source: null,
      path: null
    };
  }

  return {
    readTemperature
  };
}

module.exports = {
  createHwmonReader
};

