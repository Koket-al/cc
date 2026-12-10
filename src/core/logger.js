'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
});

/**
 * Create a leveled logger with optional rotating file output.
 * @param {{
 *   level?: 'debug'|'info'|'warn'|'error',
 *   logsDir?: string|null,
 *   fileName?: string,
 *   maxBytes?: number,
 *   maxFiles?: number,
 *   writeToFile?: boolean,
 *   echoToConsole?: boolean
 * }} [options]
 */
function createLogger(options = {}) {
  const minLevelName = options.level || 'info';
  const minLevel = LEVELS[minLevelName] ?? LEVELS.info;
  const logsDir = options.logsDir || null;
  const fileName = options.fileName || 'closed-chord.log';
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxFiles = options.maxFiles ?? 3;
  const writeToFile = Boolean(options.writeToFile && logsDir);
  const echoToConsole = Boolean(options.echoToConsole);

  let dirReady = false;

  function ensureDir() {
    if (!writeToFile || dirReady) {
      return writeToFile;
    }
    try {
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      dirReady = true;
      return true;
    } catch {
      return false;
    }
  }

  function rotateIfNeeded(logPath) {
    try {
      const stat = fs.statSync(logPath);
      if (stat.size < maxBytes) {
        return;
      }
      for (let i = maxFiles - 1; i >= 1; i -= 1) {
        const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
        const dst = `${logPath}.${i}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
    } catch {
      // Ignore rotation errors when file does not yet exist
    }
  }

  function formatMeta(meta) {
    if (meta === undefined || meta === null) {
      return '';
    }
    try {
      return ` ${JSON.stringify(meta)}`;
    } catch {
      return ' [unserializable-meta]';
    }
  }

  /**
   * @param {'debug'|'info'|'warn'|'error'} level
   * @param {string} message
   * @param {Record<string, unknown>} [meta]
   */
  function log(level, message, meta) {
    const score = LEVELS[level] ?? LEVELS.info;
    if (score < minLevel) {
      return;
    }
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message}${formatMeta(meta)}`;

    if (echoToConsole) {
      if (level === 'error') {
        console.error(line);
      } else if (level === 'warn') {
        console.warn(line);
      } else {
        console.log(line);
      }
    }

    if (writeToFile && ensureDir()) {
      const logPath = path.join(logsDir, fileName);
      try {
        rotateIfNeeded(logPath);
        fs.appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {
        // Logging failure must never crash the application
      }
    }
  }

  return {
    debug: (msg, meta) => log('debug', msg, meta),
    info: (msg, meta) => log('info', msg, meta),
    warn: (msg, meta) => log('warn', msg, meta),
    error: (msg, meta) => log('error', msg, meta),
    getLogFilePath: () => (writeToFile ? path.join(logsDir, fileName) : null)
  };
}

module.exports = {
  createLogger,
  LEVELS
};

