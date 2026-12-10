'use strict';

/**
 * System suspend adapter (`systemctl suspend`, no root needed for active local session).
 * @param {{ runner: { exec: Function }, logger?: any }} options
 */
function createSuspendAdapter({ runner, logger }) {
  async function requestSuspend() {
    const res = await runner.exec('systemctl', ['suspend'], {
      mutating: true,
      timeoutMs: 10000
    });
    if (res.blocked) {
      return { ok: true, dryRun: true, refused: false };
    }
    if (!res.ok) {
      const msg = (res.stderr || res.error?.message || `exit ${res.exitCode}`).trim();
      logger?.error('systemctl suspend failed or refused', { error: msg });
      return { ok: false, dryRun: false, refused: true, error: msg };
    }
    return { ok: true, dryRun: false, refused: false };
  }

  return {
    requestSuspend
  };
}

module.exports = {
  createSuspendAdapter
};

