'use strict';

/**
 * System suspend & poweroff adapter (`systemctl suspend` / `systemctl poweroff`,
 * no root needed for active local session).
 * @param {{ runner: { exec: Function }, logger?: any }} options
 */
function createSuspendAdapter({ runner, logger }) {
  async function runSystemctlAction(action) {
    const res = await runner.exec('systemctl', [action], {
      mutating: true,
      timeoutMs: 10000
    });
    if (res.blocked) {
      return { ok: true, dryRun: true, refused: false, action };
    }
    if (!res.ok) {
      const msg = (res.stderr || res.error?.message || `exit ${res.exitCode}`).trim();
      logger?.error(`systemctl ${action} failed or refused`, { error: msg });
      return { ok: false, dryRun: false, refused: true, action, error: msg };
    }
    return { ok: true, dryRun: false, refused: false, action };
  }

  return {
    requestSuspend: () => runSystemctlAction('suspend'),
    requestPowerOff: () => runSystemctlAction('poweroff')
  };
}

module.exports = {
  createSuspendAdapter
};

