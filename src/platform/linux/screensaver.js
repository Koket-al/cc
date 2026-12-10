'use strict';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cinnamon screensaver adapter (`cinnamon-screensaver-command`).
 * @param {{ runner: { exec: Function }, logger?: any }} options
 */
function createScreensaverAdapter({ runner, logger }) {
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
   * @param {{ confirmTimeoutMs?: number }} [opts]
   */
  async function lock(opts = {}) {
    const confirmTimeoutMs = opts.confirmTimeoutMs ?? 3000;
    const res = await runner.exec('cinnamon-screensaver-command', ['--lock'], {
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

  return {
    isActive,
    lock
  };
}

module.exports = {
  createScreensaverAdapter
};

