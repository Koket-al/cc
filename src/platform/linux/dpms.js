'use strict';

/**
 * Parse `xset q` stdout for DPMS state.
 * @param {string} stdout
 */
function parseXsetOutput(stdout) {
  const text = String(stdout || '');
  const dpmsMatch = /DPMS is (Enabled|Disabled)/i.exec(text);
  const monitorMatch = /Monitor is (On|Standby|Suspend|Off)/i.exec(text);
  return {
    dpmsEnabled: dpmsMatch ? dpmsMatch[1].toLowerCase() === 'enabled' : null,
    monitorState: monitorMatch ? monitorMatch[1] : 'unknown'
  };
}

/**
 * Display power adapter (`xset dpms force off` / `force on` and `xset q`).
 * @param {{ runner: { exec: Function }, logger?: any }} options
 */
function createDpmsAdapter({ runner, logger }) {
  async function query() {
    const res = await runner.exec('xset', ['q'], { mutating: false });
    if (!res.ok) {
      return {
        ok: false,
        dpmsEnabled: null,
        monitorState: 'unknown',
        error: res.stderr || res.error?.message || `exit ${res.exitCode}`
      };
    }
    return { ok: true, ...parseXsetOutput(res.stdout) };
  }

  async function forceOff() {
    const res = await runner.exec('xset', ['dpms', 'force', 'off'], { mutating: true });
    if (!res.ok) {
      logger?.warn('xset dpms force off failed', { error: res.stderr || res.error?.message });
    }
    return res;
  }

  async function forceOn() {
    const res = await runner.exec('xset', ['dpms', 'force', 'on'], { mutating: true });
    if (!res.ok) {
      logger?.warn('xset dpms force on failed', { error: res.stderr || res.error?.message });
    }
    return res;
  }

  return {
    query,
    forceOff,
    forceOn
  };
}

module.exports = {
  parseXsetOutput,
  createDpmsAdapter
};

