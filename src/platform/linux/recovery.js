'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveStatePaths } = require('../../core/defaults');

/**
 * Atomically write JSON to disk with `0o600` permissions (`tmp -> fsync -> rename`).
 * @param {string} filePath
 * @param {any} data
 */
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * Manage atomic persistence of original GSettings keys and verified crash recovery.
 *
 * @param {{
 *   gsettings: {
 *     schema: string,
 *     setAndVerifyKey: Function,
 *     getKey: Function
 *   },
 *   upower?: { readSnapshot: Function },
 *   screensaver?: { lock: Function },
 *   suspend?: { requestSuspend: Function },
 *   stateFile?: string,
 *   logger?: any
 * }} options
 */
function createRecoveryManager({
  gsettings,
  powerprofile,
  upower,
  screensaver,
  suspend,
  stateFile = resolveStatePaths().originalSettingsFile,
  logger
}) {
  function hasPendingRecovery() {
    return fs.existsSync(stateFile);
  }

  function readOriginals() {
    if (!fs.existsSync(stateFile)) {
      return null;
    }
    const raw = fs.readFileSync(stateFile, 'utf8');
    return JSON.parse(raw);
  }

  /**
   * Persist original GSettings values BEFORE any mutation.
   * @param {{ keys: Record<string, string>, modifiedKeys: string[], originalPowerProfile?: string|null, pid?: number }} payload
   */
  function saveOriginals({ keys, modifiedKeys, originalPowerProfile = null, pid = process.pid }) {
    const record = {
      version: 1,
      pid,
      timestamp: new Date().toISOString(),
      schema: gsettings.schema,
      keys: { ...keys },
      modifiedKeys: [...modifiedKeys],
      originalPowerProfile: originalPowerProfile || null
    };
    writeJsonAtomic(stateFile, record);
    logger?.info('Persisted original GSettings before mutation', {
      stateFile,
      modifiedKeys
    });
    return record;
  }

  /**
   * Update the persisted original power profile atomically while recovery state is active.
   * @param {string|null} originalPowerProfile
   */
  function setOriginalPowerProfile(originalPowerProfile) {
    if (!hasPendingRecovery()) {
      return null;
    }
    const record = readOriginals();
    const updated = {
      ...record,
      originalPowerProfile: originalPowerProfile || null
    };
    writeJsonAtomic(stateFile, updated);
    logger?.info('Updated persisted original power profile', {
      stateFile,
      originalPowerProfile: updated.originalPowerProfile
    });
    return updated;
  }

  /**
   * Restore all modified (and any drifted lid-close) keys from `original-settings.json`,
   * verify each restored value via read-back, and delete the state file ONLY after
   * verified restore.
   *
   * @param {{ dryRun?: boolean, handleClosedLidOnRecovery?: boolean }} [opts]
   */
  async function restoreAndVerify(opts = {}) {
    if (!hasPendingRecovery()) {
      return { needed: false, ok: true, restoredKeys: [] };
    }

    let record;
    try {
      record = readOriginals();
    } catch (err) {
      logger?.error('Failed to read original-settings.json', { error: err.message });
      return { needed: true, ok: false, restoredKeys: [], error: err.message };
    }

    const keysToCheck = new Set([
      ...(Array.isArray(record.modifiedKeys) ? record.modifiedKeys : []),
      ...Object.keys(record.keys || {})
    ]);

    const restoredKeys = [];
    const errors = [];

    for (const key of keysToCheck) {
      if (!Object.prototype.hasOwnProperty.call(record.keys || {}, key)) {
        continue;
      }
      const originalValue = record.keys[key];
      try {
        const currentValue = await gsettings.getKey(key);
        if (currentValue === originalValue) {
          restoredKeys.push({ key, value: originalValue, alreadyRestored: true });
          continue;
        }
        const res = await gsettings.setAndVerifyKey(key, originalValue);
        if (res.dryRun) {
          restoredKeys.push({ key, value: originalValue, dryRun: true });
        } else if (res.verified) {
          restoredKeys.push({ key, value: originalValue, verified: true });
        } else {
          errors.push(`${key}: expected ${originalValue}, got ${res.actual}`);
        }
      } catch (err) {
        errors.push(`${key}: ${err.message}`);
      }
    }

    if (errors.length > 0) {
      const msg = errors.join('; ');
      logger?.error('Failed to verify restored settings; keeping state file', { errors });
      return { needed: true, ok: false, restoredKeys, error: msg };
    }

    // Restore original desktop power profile if we changed it during lid-close
    if (record.originalPowerProfile && powerprofile) {
      try {
        const profRes = await powerprofile.setProfile(record.originalPowerProfile);
        restoredKeys.push({
          key: 'power-profile',
          value: record.originalPowerProfile,
          ok: Boolean(profRes.ok),
          dryRun: Boolean(profRes.dryRun)
        });
      } catch (err) {
        logger?.warn('Failed to restore original power profile', {
          profile: record.originalPowerProfile,
          error: err.message
        });
      }
    }

    // Delete file ONLY after verified restore (unless dry-run left real keys unmutated)
    if (!opts.dryRun) {
      try {
        if (fs.existsSync(stateFile)) {
          fs.unlinkSync(stateFile);
        }
      } catch (err) {
        logger?.error('Restored settings but failed to delete state file', { error: err.message });
        return { needed: true, ok: false, restoredKeys, error: err.message };
      }
    }

    logger?.info('Verified original settings restored and cleared recovery state', {
      restoredKeys: restoredKeys.map((r) => r.key)
    });

    // Invariant 6: if recovery happened while the lid is closed, lock and request suspend
    let lidClosedAction = null;
    if (opts.handleClosedLidOnRecovery && upower) {
      try {
        const snap = await upower.readSnapshot();
        if (snap && snap.lidIsClosed === true) {
          logger?.warn('Lid is closed during crash recovery; locking and requesting suspend');
          if (screensaver) {
            await screensaver.lock();
          }
          if (suspend) {
            lidClosedAction = await suspend.requestSuspend();
          }
        }
      } catch (err) {
        logger?.error('Closed-lid recovery check failed', { error: err.message });
      }
    }

    return {
      needed: true,
      ok: true,
      restoredKeys,
      lidClosedAction
    };
  }

  function discardStateFile() {
    if (fs.existsSync(stateFile)) {
      fs.unlinkSync(stateFile);
    }
  }

  return {
    stateFile,
    hasPendingRecovery,
    readOriginals,
    saveOriginals,
    setOriginalPowerProfile,
    restoreAndVerify,
    discardStateFile
  };
}

module.exports = {
  writeJsonAtomic,
  createRecoveryManager
};

