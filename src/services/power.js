'use strict';

const { LID_ACTION_KEYS, SAFE_LID_ACTION } = require('../core/defaults');

/**
 * Orchestrates live/dry-run power protection, read-back verification,
 * ordered Finish & Sleep teardown, and crash/exit restoration via the
 * platform interface.
 *
 * @param {{
 *   platform: {
 *     runner: { isDryRun: Function },
 *     gsettings: { listLidCloseKeys: Function, getRange: Function, setAndVerifyKey: Function },
 *     inhibitor: { acquire: Function, release: Function, isActive: Function },
 *     screensaver: { lock: Function },
 *     dpms: { query: Function, forceOff: Function, forceOn: Function },
 *     suspend: { requestSuspend: Function },
 *     recovery: { saveOriginals: Function, restoreAndVerify: Function, hasPendingRecovery: Function },
 *     spawnWatchdog: Function,
 *     statePaths: { originalSettingsFile: string }
 *   },
 *   mediaService: { stopOrPausePlayers: Function, getSnapshot: Function },
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   onNotification?: (payload: { title: string, body: string, urgency?: string }) => void
 * }} options
 */
function createPowerService({ platform, mediaService, logger, onNotification }) {
  let watchdogHandle = null;
  let activeArm = false;
  let savedPowerProfile = null;
  let consecutiveMonitorOff = 0;

  function notify(title, body, urgency = 'normal') {
    logger?.info(`Notice: ${title} — ${body}`);
    if (typeof onNotification === 'function') {
      try {
        onNotification({ title, body, urgency });
      } catch {
        // Ignore notification errors
      }
    }
  }

  function stopWatchdog() {
    if (watchdogHandle) {
      watchdogHandle.stop();
      watchdogHandle = null;
    }
  }

  /**
   * Arm protection BEFORE the lid closes (Invariant 2) and fail closed
   * if read-back verification fails (Invariant 3).
   *
   * @param {{ layerMode?: 'both'|'settings-only'|'inhibitor-only', failsafeMs?: number }} [opts]
   */
  async function arm(opts = {}) {
    const dryRun = platform.runner.isDryRun();
    const layerMode = opts.layerMode || 'both';
    const useSettings = layerMode === 'both' || layerMode === 'settings-only';
    const useInhibitor = layerMode === 'both' || layerMode === 'inhibitor-only';

    try {
      const lidKeys = await platform.gsettings.listLidCloseKeys();
      const modifiedKeys = useSettings ? [...LID_ACTION_KEYS] : [];

      if (useSettings) {
        for (const key of LID_ACTION_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(lidKeys, key)) {
            throw new Error(`Expected GSettings key ${key} not found`);
          }
          const range = await platform.gsettings.getRange(key);
          const literal = `'${SAFE_LID_ACTION}'`;
          if (range.kind === 'enum' && !range.values.includes(literal)) {
            throw new Error(`GSettings key ${key} does not allow ${literal}`);
          }
        }
      }

      if (dryRun) {
        if (useInhibitor) {
          await platform.inhibitor.acquire({ failsafeMs: opts.failsafeMs });
        }
        if (useSettings) {
          for (const key of modifiedKeys) {
            await platform.gsettings.setAndVerifyKey(key, SAFE_LID_ACTION);
          }
        }
        activeArm = true;
        return { ok: true, dryRun: true, verified: false, layerMode };
      }

      // Live mode: Invariant 4 — persist all lid-close* keys BEFORE any mutation
      platform.recovery.saveOriginals({
        keys: lidKeys,
        modifiedKeys
      });

      watchdogHandle = platform.spawnWatchdog({
        stateFile: platform.statePaths.originalSettingsFile,
        dryRun: false
      });

      // Layer 2: acquire and verify sleep inhibitor
      if (useInhibitor) {
        const inhRes = await platform.inhibitor.acquire({ failsafeMs: opts.failsafeMs });
        if (!inhRes.ok || !inhRes.verified) {
          throw new Error(inhRes.error || 'Sleep inhibitor verification failed');
        }
      }

      // Layer 1: apply and verify settings override via read-back
      if (useSettings) {
        for (const key of modifiedKeys) {
          const setRes = await platform.gsettings.setAndVerifyKey(key, SAFE_LID_ACTION);
          if (!setRes.ok || !setRes.verified) {
            throw new Error(
              `Read-back mismatch for ${key}: expected '${SAFE_LID_ACTION}', got ${setRes.actual}`
            );
          }
        }
      }

      activeArm = true;
      logger?.info('Protection armed and verified by read-back', { layerMode, modifiedKeys });
      return { ok: true, dryRun: false, verified: true, layerMode };
    } catch (err) {
      logger?.error('Arming protection failed; failing closed and rolling back', {
        error: err.message
      });
      await rollbackPartialArm(dryRun);
      return {
        ok: false,
        dryRun,
        verified: false,
        reason: err.message
      };
    }
  }

  async function rollbackPartialArm(dryRun) {
    activeArm = false;
    try {
      await platform.inhibitor.release();
    } catch {
      // Ignore
    }
    try {
      if (platform.recovery.hasPendingRecovery()) {
        await platform.recovery.restoreAndVerify({ dryRun, handleClosedLidOnRecovery: false });
      }
    } catch (err) {
      logger?.error('Rollback restore failed', { error: err.message });
    }
    stopWatchdog();
  }

  async function handleProtectedLidClose({
    lock = true,
    displayOff = true,
    powerSaver = true,
    awayMessage
  } = {}) {
    consecutiveMonitorOff = 0;
    const results = {};
    if (lock) {
      results.lock = await platform.screensaver.lock({ awayMessage });
      if (!results.lock.ok) {
        notify('Screen lock warning', 'Could not lock screen when lid closed.', 'critical');
      }
    }
    if (displayOff) {
      results.dpms = await platform.dpms.forceOff();
    }
    if (powerSaver && platform.powerprofile) {
      try {
        const cur = await platform.powerprofile.getProfile();
        if (cur.available && cur.profile && cur.profile !== 'power-saver') {
          if (!platform.runner.isDryRun() && typeof platform.recovery.setOriginalPowerProfile === 'function') {
            platform.recovery.setOriginalPowerProfile(cur.profile);
          }
          savedPowerProfile = cur.profile;
          results.powerProfile = await platform.powerprofile.setPowerSaver();
        } else {
          results.powerProfile = { ok: true, skipped: true, profile: cur.profile || null, available: cur.available };
        }
      } catch (err) {
        logger?.warn('Could not enable power-saver profile on lid close', { error: err.message });
        results.powerProfile = { ok: false, error: err.message };
      }
    }
    return results;
  }

  async function updateLockScreenStatus(awayMessage) {
    if (typeof platform.screensaver.updateLockMessageIfActive !== 'function') {
      return { ok: true, skipped: true };
    }
    return platform.screensaver.updateLockMessageIfActive(awayMessage);
  }

  async function reassertDisplayOffIfNeeded() {
    const q = await platform.dpms.query();
    if (!q.ok || q.monitorState === 'On' || q.monitorState === 'unknown') {
      consecutiveMonitorOff = 0;
      logger?.debug('Re-asserting display off while lid closed', { monitorState: q.monitorState });
      const res = await platform.dpms.forceOff();
      return { ...res, consecutiveOff: 0, backoffActive: false };
    }
    consecutiveMonitorOff += 1;
    return {
      ok: true,
      skipped: true,
      monitorState: q.monitorState,
      consecutiveOff: consecutiveMonitorOff,
      backoffActive: consecutiveMonitorOff >= 2
    };
  }

  async function handleProtectedLidOpen() {
    consecutiveMonitorOff = 0;
    const dpmsRes = await platform.dpms.forceOn();
    if (savedPowerProfile && platform.powerprofile) {
      const target = savedPowerProfile;
      savedPowerProfile = null;
      try {
        if (!platform.runner.isDryRun() && typeof platform.recovery.setOriginalPowerProfile === 'function') {
          platform.recovery.setOriginalPowerProfile(null);
        }
        await platform.powerprofile.setProfile(target);
      } catch (err) {
        logger?.warn('Could not restore power profile on lid open', { target, error: err.message });
      }
    }
    return dpmsRes;
  }

  /**
   * Ordered teardown (Section 4.3). Every step logs and no failed step aborts
   * subsequent steps.
   *
   * @param {{
   *   reason: string,
   *   suspendRequested: boolean,
   *   trackedPlayers: string[],
   *   lidIsClosed: boolean,
   *   lockOnLidClose?: boolean
   * }} params
   */
  async function teardown({
    reason,
    suspendRequested,
    powerAction = 'suspend',
    trackedPlayers = [],
    lidIsClosed = false,
    lockOnLidClose = true
  }) {
    const dryRun = platform.runner.isDryRun();
    const steps = [];

    // Step 1: Stop or pause ONLY tracked players that are currently Playing
    try {
      const snap = mediaService.getSnapshot();
      const playingSet = new Set(snap.playingPlayers.map((p) => p.id));
      const targets = trackedPlayers.filter((id) => playingSet.has(id));
      if (targets.length > 0) {
        const mediaResults = await mediaService.stopOrPausePlayers(targets);
        steps.push({ step: 'stop-or-pause-media', ok: true, results: mediaResults });
        const failures = mediaResults.filter((r) => !r.ok);
        if (failures.length > 0) {
          notify(
            'Could not pause player',
            failures.map((f) => f.reason || f.playerId).join('; '),
            'normal'
          );
        }
      } else {
        steps.push({ step: 'stop-or-pause-media', ok: true, skipped: true });
      }
    } catch (err) {
      logger?.error('Teardown step 1 (media) failed', { error: err.message });
      steps.push({ step: 'stop-or-pause-media', ok: false, error: err.message });
    }

    // Step 2: Mark Listening Mode ended locally
    activeArm = false;
    steps.push({ step: 'end-listening-mode', ok: true, reason });

    // Step 3: Restore original settings and verify by read-back
    consecutiveMonitorOff = 0;
    try {
      const restoreRes = await platform.recovery.restoreAndVerify({
        dryRun,
        handleClosedLidOnRecovery: false
      });
      steps.push({ step: 'restore-settings', ...restoreRes });
      if (!restoreRes.ok) {
        notify('Settings restore warning', restoreRes.error || 'Could not verify restored lid settings', 'critical');
      }
      const recoveredProfile =
        Array.isArray(restoreRes?.restoredKeys) &&
        restoreRes.restoredKeys.some((r) => r.key === 'power-profile');
      if (savedPowerProfile && platform.powerprofile && !recoveredProfile) {
        await platform.powerprofile.setProfile(savedPowerProfile);
      }
      savedPowerProfile = null;
    } catch (err) {
      logger?.error('Teardown step 3 (restore) failed', { error: err.message });
      steps.push({ step: 'restore-settings', ok: false, error: err.message });
      savedPowerProfile = null;
    }
    stopWatchdog();

    // Step 4: Lock session if suspending or lid is closed (or Finish & Sleep)
    const shouldLock = suspendRequested || (lidIsClosed && lockOnLidClose);
    if (shouldLock) {
      try {
        const lockRes = await platform.screensaver.lock({
          confirmTimeoutMs: 3000,
          awayMessage: ''
        });
        steps.push({ step: 'lock-screen', ...lockRes });
        if (!lockRes.ok || (!dryRun && !lockRes.confirmed)) {
          notify(
            'Lock warning',
            lockRes.error || 'Screen lock did not confirm; continuing teardown for safety',
            'critical'
          );
        }
      } catch (err) {
        logger?.error('Teardown step 4 (lock) failed', { error: err.message });
        steps.push({ step: 'lock-screen', ok: false, error: err.message });
      }
    } else {
      steps.push({ step: 'lock-screen', ok: true, skipped: true });
    }

    // Step 5: Release sleep inhibitor BEFORE requesting suspend
    try {
      const inhRelease = await platform.inhibitor.release();
      steps.push({ step: 'release-inhibitor', ...inhRelease });
    } catch (err) {
      logger?.error('Teardown step 5 (release inhibitor) failed', { error: err.message });
      steps.push({ step: 'release-inhibitor', ok: false, error: err.message });
    }

    // Step 6: Request normal suspend or shutdown when required
    let suspended = false;
    let suspendRefused = false;
    if (suspendRequested) {
      try {
        const useShutdown = powerAction === 'shutdown' && typeof platform.suspend.requestPowerOff === 'function';
        const suspRes = useShutdown
          ? await platform.suspend.requestPowerOff()
          : await platform.suspend.requestSuspend();
        steps.push({ step: useShutdown ? 'poweroff' : 'suspend', ...suspRes });
        suspended = Boolean(suspRes.ok);
        suspendRefused = Boolean(suspRes.refused);
        if (suspendRefused) {
          notify(
            useShutdown ? 'Shutdown refused' : 'Suspend refused',
            suspRes.error || `System refused ${useShutdown ? 'shutdown' : 'suspend'}; settings are restored.`,
            'critical'
          );
        }
      } catch (err) {
        logger?.error('Teardown step 6 (power action) failed', { error: err.message, powerAction });
        steps.push({ step: powerAction === 'shutdown' ? 'poweroff' : 'suspend', ok: false, error: err.message });
        suspendRefused = true;
      }
    } else {
      steps.push({ step: 'suspend', ok: true, skipped: true });
    }

    return {
      ok: true,
      dryRun,
      suspended,
      suspendRefused,
      steps
    };
  }

  /**
   * Emergency cleanup for unexpected signals, quit, or external PrepareForSleep.
   */
  async function emergencyCleanup({ handleClosedLid = false } = {}) {
    const dryRun = platform.runner.isDryRun();
    activeArm = false;
    consecutiveMonitorOff = 0;
    let res = { needed: false, ok: true };
    try {
      res = await platform.recovery.restoreAndVerify({
        dryRun,
        handleClosedLidOnRecovery: handleClosedLid && !dryRun
      });
    } catch (err) {
      logger?.error('Emergency settings restore failed', { error: err.message });
    }
    const recoveredProfile =
      Array.isArray(res?.restoredKeys) &&
      res.restoredKeys.some((r) => r.key === 'power-profile');
    if (savedPowerProfile && platform.powerprofile && !recoveredProfile) {
      try {
        await platform.powerprofile.setProfile(savedPowerProfile);
      } catch {
        // Ignore
      }
    }
    savedPowerProfile = null;
    try {
      await platform.inhibitor.release();
    } catch {
      // Ignore
    }
    stopWatchdog();
    return res;
  }

  return {
    arm,
    teardown,
    emergencyCleanup,
    handleProtectedLidClose,
    updateLockScreenStatus,
    reassertDisplayOffIfNeeded,
    handleProtectedLidOpen,
    isArmed: () => activeArm
  };
}

module.exports = {
  createPowerService
};

