'use strict';

const { EventEmitter } = require('node:events');
const { createGdbusMonitor } = require('./gdbus');

const SCREENSAVER_DEST = 'org.cinnamon.ScreenSaver';
const SCREENSAVER_PATH = '/org/cinnamon/ScreenSaver';
const SCREENSAVER_IFACE = 'org.cinnamon.ScreenSaver';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sanitize an away-message string for Cinnamon's `clock.py`, which formats
 * `away_message` directly inside Pango XML markup without escaping `<`, `>`, or `&`.
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeAwayMessage(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[^A-Za-z0-9 .,:;()\-_/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Cinnamon screensaver adapter (`cinnamon-screensaver-command` + D-Bus `ActiveChanged`).
 * @param {{ runner: { exec: Function, spawnLongRunning?: Function }, logger?: any }} options
 */
function createScreensaverAdapter({ runner, logger }) {
  const emitter = new EventEmitter();
  let monitor = null;
  let lastLockCommandAt = 0;

  async function isActive() {
    const res = await runner.exec('cinnamon-screensaver-command', ['--query'], {
      mutating: false
    });
    if (!res.ok) {
      return { ok: false, active: null, raw: res.stderr || res.error?.message || '' };
    }
    const text = res.stdout.trim();
    const active = /\bis active\b/i.test(text);
    return { ok: true, active, raw: text };
  }

  /**
   * Lock the session and wait up to `confirmTimeoutMs` (default 3000ms) for
   * confirmation via `--query`. Never throws so teardown always continues.
   *
   * @param {{ confirmTimeoutMs?: number, awayMessage?: string }} [opts]
   */
  async function lock(opts = {}) {
    const confirmTimeoutMs = opts.confirmTimeoutMs ?? 3000;
    const args = ['--lock'];
    if (opts.awayMessage !== undefined && opts.awayMessage !== null) {
      args.push('--away-message', sanitizeAwayMessage(opts.awayMessage));
    }

    lastLockCommandAt = Date.now();
    const res = await runner.exec('cinnamon-screensaver-command', args, {
      mutating: true
    });
    if (res.blocked) {
      return { ok: true, dryRun: true, confirmed: false };
    }
    if (!res.ok) {
      const msg = res.stderr || res.error?.message || `exit ${res.exitCode}`;
      logger?.warn('cinnamon-screensaver-command --lock failed', { error: msg });
      return { ok: false, dryRun: false, confirmed: false, error: msg };
    }

    const deadline = Date.now() + confirmTimeoutMs;
    while (Date.now() < deadline) {
      const q = await isActive();
      if (q.ok && q.active === true) {
        return { ok: true, dryRun: false, confirmed: true };
      }
      await sleep(250);
    }

    logger?.warn('Screen lock command ran but screensaver did not confirm active within timeout');
    return {
      ok: true,
      dryRun: false,
      confirmed: false,
      error: 'Lock confirmation timed out'
    };
  }

  /**
   * Update the native Cinnamon lock-screen away message ONLY if the screensaver
   * is already active. Never locks an unlocked session and never unlocks.
   *
   * @param {string} awayMessage
   */
  async function updateLockMessageIfActive(awayMessage) {
    const q = await isActive();
    if (!q.ok || q.active !== true) {
      return { ok: true, skipped: true };
    }
    return lock({ awayMessage, confirmTimeoutMs: 500 });
  }

  function startMonitor() {
    if (monitor || typeof runner.spawnLongRunning !== 'function') {
      return;
    }
    monitor = createGdbusMonitor({
      runner,
      bus: 'session',
      dest: SCREENSAVER_DEST,
      objectPath: SCREENSAVER_PATH
    });
    monitor.on('signal', (sig) => {
      if (sig.interfaceName === SCREENSAVER_IFACE && sig.signalName === 'ActiveChanged') {
        const active = Boolean(sig.args);
        const justLockedByUs = Date.now() - lastLockCommandAt < 2500;
        emitter.emit('active-changed', { active, justLockedByUs });
      }
    });
    monitor.on('error', (err) => {
      logger?.debug('Screensaver monitor error', { error: err.message });
    });
    monitor.start();
  }

  function stopMonitor() {
    if (monitor) {
      monitor.stop();
      monitor = null;
    }
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    startMonitor,
    stopMonitor,
    isActive,
    lock,
    updateLockMessageIfActive
  };
}

module.exports = {
  sanitizeAwayMessage,
  createScreensaverAdapter
};
