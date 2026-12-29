'use strict';

const VALID_PROFILE_RE = /^[a-z0-9-]+$/i;

/**
 * Desktop power profile adapter backed by `powerprofilesctl` (`power-profiles-daemon`).
 * Uses D-Bus user session calls with no root privileges or `/etc` modifications.
 *
 * @param {{ runner: { exec: Function }, logger?: any }} options
 */
function createPowerProfileAdapter({ runner, logger }) {
  async function getProfile() {
    const res = await runner.exec('powerprofilesctl', ['get'], { mutating: false });
    if (!res.ok) {
      return {
        available: false,
        profile: null,
        error: res.stderr || res.error?.message || `exit ${res.exitCode}`
      };
    }
    const profile = String(res.stdout || '').trim();
    if (!VALID_PROFILE_RE.test(profile)) {
      return {
        available: false,
        profile: null,
        error: `Unexpected powerprofilesctl output: ${profile}`
      };
    }
    return {
      available: true,
      profile
    };
  }

  async function setProfile(profile) {
    const target = String(profile || '').trim();
    if (!VALID_PROFILE_RE.test(target)) {
      return {
        ok: false,
        profile: target,
        error: `Invalid power profile name: ${target}`
      };
    }
    const res = await runner.exec('powerprofilesctl', ['set', target], { mutating: true });
    if (!res.ok) {
      logger?.warn('powerprofilesctl set failed', {
        profile: target,
        error: res.stderr || res.error?.message
      });
    }
    return {
      ok: Boolean(res.ok),
      dryRun: Boolean(res.dryRun),
      profile: target,
      error: res.ok ? undefined : (res.stderr || res.error?.message || `exit ${res.exitCode}`)
    };
  }

  async function setPowerSaver() {
    return setProfile('power-saver');
  }

  return {
    getProfile,
    setProfile,
    setPowerSaver
  };
}

module.exports = {
  createPowerProfileAdapter
};

