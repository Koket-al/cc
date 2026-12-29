'use strict';

const { EventEmitter } = require('node:events');
const {
  STATES,
  END_TRIGGERS,
  getEffectiveLidClosedPauseMs,
  createInitialState,
  transition
} = require('./session');

/**
 * Coordinates the pure session state machine with media, lid, battery,
 * temperature, and power services. Free of Electron dependencies so full
 * orchestration can be tested directly under `node:test`.
 */
function createCoordinator({
  platform,
  settingsStore,
  mediaService,
  lidService,
  batteryService,
  temperatureService,
  powerService,
  logger,
  onNotification,
  layerMode = 'both',
  failsafeMs = 0
}) {
  const emitter = new EventEmitter();

  let sessionState = createInitialState(false);
  let debounceTimer = null;
  let idleTimeoutTimer = null;
  let lidClosedPauseTimer = null;
  let safetySampleTimer = null;
  let dpmsReassertTimer = null;
  let uiTempTimer = null;
  let windowVisible = false;
  let degradedNotices = new Map();
  let queue = Promise.resolve();

  function getSessionConfig() {
    const s = settingsStore.get();
    return {
      autoActivate: s.autoActivate,
      playbackDebounceMs: s.playbackDebounceMs,
      idleTimeoutMs: s.idleTimeoutMinutes * 60 * 1000,
      lidClosedPauseTimeoutMs: (s.lidClosedPauseTimeoutSec ?? 1200) * 1000,
      lidClosedPauseAction: s.lidClosedPauseAction || 'shutdown',
      finishPowerAction: s.lidClosedPauseAction || 'shutdown',
      lockOnLidClose: s.lockOnLidClose,
      displayOffOnLidClose: s.displayOffOnLidClose
    };
  }

  function formatShortDuration(sec) {
    if (sec >= 60 && sec % 60 === 0) {
      return `${sec / 60}m`;
    }
    return `${sec}s`;
  }

  function formatLockScreenStatus(status) {
    const cfg = getSessionConfig();
    const effectiveSec = Math.round(getEffectiveLidClosedPauseMs(cfg) / 1000);
    const isShutdown = cfg.lidClosedPauseAction !== 'suspend';
    if (status === STATES.GRACE) {
      if (effectiveSec <= 0) {
        return 'Closed Chord: Listening Mode active (paused)';
      }
      const dur = formatShortDuration(effectiveSec);
      return isShutdown
        ? `Closed Chord: Audio paused - shutting down in ${dur}`
        : `Closed Chord: Audio paused - sleeping in ${dur}`;
    }
    if (effectiveSec <= 0) {
      return 'Closed Chord: Listening Mode active';
    }
    const dur = formatShortDuration(effectiveSec);
    return isShutdown
      ? `Closed Chord: Listening Mode active - pause audio to shut down in ${dur}`
      : `Closed Chord: Listening Mode active - pause audio to sleep in ${dur}`;
  }

  function clearTimer(ref) {
    if (ref) clearTimeout(ref);
    return null;
  }

  function clearIntervalRef(ref) {
    if (ref) clearInterval(ref);
    return null;
  }

  function buildPublicSnapshot() {
    const settings = settingsStore.get();
    const media = mediaService.getSnapshot();
    const lid = lidService.getState();
    const battery = batteryService.getSnapshot();
    const temperature = temperatureService.getSnapshot();
    const dryRun = platform.runner.isDryRun();

    const idleTimeoutMs = settings.idleTimeoutMinutes * 60 * 1000;
    const graceRemainingMs =
      sessionState.status === STATES.GRACE && sessionState.graceStartedAt !== null
        ? Math.max(0, idleTimeoutMs - (Date.now() - sessionState.graceStartedAt))
        : null;
    const lidClosedPauseEffectiveMs =
      sessionState.status === STATES.GRACE && sessionState.lidClosedPauseStartedAt !== null
        ? getEffectiveLidClosedPauseMs(getSessionConfig())
        : null;
    const lidClosedPauseRemainingMs =
      lidClosedPauseEffectiveMs !== null && sessionState.lidClosedPauseStartedAt !== null
        ? Math.max(0, lidClosedPauseEffectiveMs - (Date.now() - sessionState.lidClosedPauseStartedAt))
        : null;

    let statusLabel = sessionState.status;
    if (sessionState.status === STATES.LISTENING && sessionState.protected) {
      statusLabel = dryRun ? 'Listening (dry-run)' : 'Listening (protected)';
    } else if (sessionState.status === STATES.IDLE && sessionState.armFailureReason) {
      statusLabel = 'Not protected: closing the lid will suspend';
    }

    return {
      dryRun,
      status: sessionState.status,
      statusLabel,
      protected: sessionState.protected && !dryRun,
      armSimulated: sessionState.protected && dryRun,
      armFailureReason: sessionState.armFailureReason,
      trackedPlayers: [...sessionState.trackedPlayers],
      graceStartedAt: sessionState.graceStartedAt,
      graceRemainingMs,
      idleTimeoutMs,
      lidClosedPauseStartedAt: sessionState.lidClosedPauseStartedAt,
      lidClosedPauseEffectiveMs,
      lidClosedPauseRemainingMs,
      lidClosedPauseAction: settings.lidClosedPauseAction || 'shutdown',
      media,
      lid,
      battery,
      temperature,
      settings,
      degraded: [...degradedNotices.values()]
    };
  }

  function emitSnapshot() {
    emitter.emit('state', buildPublicSnapshot());
  }

  function notify(title, body, urgency = 'normal') {
    if (typeof onNotification === 'function') {
      try {
        onNotification({ title, body, urgency });
      } catch {
        // Ignore
      }
    }
  }

  function startSafetySampling() {
    if (safetySampleTimer) return;
    const ms = settingsStore.get().sampleIntervalMs || 5000;
    batteryService.resetCounters();
    temperatureService.resetCounters();
    safetySampleTimer = setInterval(() => {
      temperatureService.sampleOnce({ countCriticalSample: true });
      batteryService.sampleTick().catch((err) => {
        logger?.debug('Battery sampleTick failed', { error: err.message });
      });
    }, ms);
    if (typeof safetySampleTimer.unref === 'function') safetySampleTimer.unref();
  }

  function stopSafetySampling() {
    safetySampleTimer = clearIntervalRef(safetySampleTimer);
    batteryService.resetCounters();
    temperatureService.resetCounters();
  }

  function scheduleNextDisplayReassert(delayMs) {
    dpmsReassertTimer = clearTimer(dpmsReassertTimer);
    dpmsReassertTimer = setTimeout(async () => {
      dpmsReassertTimer = null;
      if (
        (sessionState.status !== STATES.LISTENING && sessionState.status !== STATES.GRACE) ||
        !sessionState.lidIsClosed ||
        !settingsStore.get().displayOffOnLidClose
      ) {
        return;
      }
      let nextDelay = settingsStore.get().displayReassertIntervalMs || 30000;
      try {
        const res = await powerService.reassertDisplayOffIfNeeded();
        if (res && res.backoffActive) {
          nextDelay = Math.max(nextDelay, 120000);
        }
      } catch {
        // Ignore
      }
      if (
        (sessionState.status === STATES.LISTENING || sessionState.status === STATES.GRACE) &&
        sessionState.lidIsClosed &&
        settingsStore.get().displayOffOnLidClose
      ) {
        scheduleNextDisplayReassert(nextDelay);
      }
    }, delayMs);
    if (typeof dpmsReassertTimer.unref === 'function') dpmsReassertTimer.unref();
  }

  function startDisplayReassert() {
    if (dpmsReassertTimer) return;
    const ms = settingsStore.get().displayReassertIntervalMs || 30000;
    scheduleNextDisplayReassert(ms);
  }

  function stopDisplayReassert() {
    dpmsReassertTimer = clearTimer(dpmsReassertTimer);
  }

  function setWindowVisible(visible) {
    windowVisible = Boolean(visible);
    if (windowVisible) {
      temperatureService.sampleOnce({ countCriticalSample: false });
      if (!uiTempTimer) {
        const ms = settingsStore.get().sampleIntervalMs || 5000;
        uiTempTimer = setInterval(() => {
          if (windowVisible && !safetySampleTimer) {
            temperatureService.sampleOnce({ countCriticalSample: false });
          }
        }, ms);
        if (typeof uiTempTimer.unref === 'function') uiTempTimer.unref();
      }
      emitSnapshot();
    } else {
      uiTempTimer = clearIntervalRef(uiTempTimer);
    }
  }

  function setDegraded(key, reason) {
    if (!reason) {
      degradedNotices.delete(key);
    } else {
      degradedNotices.set(key, { key, reason });
    }
    emitSnapshot();
  }

  async function executeEffect(effect) {
    switch (effect.type) {
      case 'SCHEDULE_DEBOUNCE': {
        debounceTimer = clearTimer(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          const playingIds = mediaService.getSnapshot().playingPlayers.map((p) => p.id);
          dispatch({
            type: 'DEBOUNCE_ELAPSED',
            playingPlayerIds: playingIds,
            now: Date.now()
          }).catch(() => {});
        }, effect.delayMs);
        if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
        break;
      }

      case 'CANCEL_DEBOUNCE': {
        debounceTimer = clearTimer(debounceTimer);
        break;
      }

      case 'SCHEDULE_IDLE_TIMEOUT': {
        idleTimeoutTimer = clearTimer(idleTimeoutTimer);
        idleTimeoutTimer = setTimeout(() => {
          idleTimeoutTimer = null;
          dispatch({ type: 'IDLE_TIMEOUT_ELAPSED', now: Date.now() }).catch(() => {});
        }, effect.delayMs);
        if (typeof idleTimeoutTimer.unref === 'function') idleTimeoutTimer.unref();
        break;
      }

      case 'CANCEL_IDLE_TIMEOUT': {
        idleTimeoutTimer = clearTimer(idleTimeoutTimer);
        break;
      }

      case 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT': {
        lidClosedPauseTimer = clearTimer(lidClosedPauseTimer);
        lidClosedPauseTimer = setTimeout(() => {
          lidClosedPauseTimer = null;
          dispatch({ type: 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED', now: Date.now() }).catch(() => {});
        }, effect.delayMs);
        if (typeof lidClosedPauseTimer.unref === 'function') lidClosedPauseTimer.unref();
        break;
      }

      case 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT': {
        lidClosedPauseTimer = clearTimer(lidClosedPauseTimer);
        break;
      }

      case 'START_SAFETY_SAMPLING': {
        startSafetySampling();
        break;
      }

      case 'STOP_SAFETY_SAMPLING': {
        stopSafetySampling();
        break;
      }

      case 'START_DISPLAY_REASSERT': {
        startDisplayReassert();
        break;
      }

      case 'STOP_DISPLAY_REASSERT': {
        stopDisplayReassert();
        break;
      }

      case 'ARM_PROTECTION': {
        const res = await powerService.arm({ layerMode, failsafeMs });
        if (res.ok) {
          const playingIds = mediaService.getSnapshot().playingPlayers.map((p) => p.id);
          return {
            type: 'ARM_SUCCEEDED',
            playingPlayerIds: playingIds,
            now: Date.now()
          };
        }
        return {
          type: 'ARM_FAILED',
          reason: res.reason || 'Arming verification failed'
        };
      }

      case 'NOTIFY_ARM_FAILED': {
        notify(
          'Not protected: closing the lid will suspend',
          effect.reason || 'Could not verify lid protection.',
          'critical'
        );
        break;
      }

      case 'HANDLE_PROTECTED_LID_CLOSE': {
        await powerService.handleProtectedLidClose({
          lock: effect.lock,
          displayOff: effect.displayOff,
          powerSaver: Boolean(settingsStore.get().powerSaverOnLidClose),
          awayMessage: formatLockScreenStatus(sessionState.status)
        });
        break;
      }

      case 'UPDATE_LOCK_SCREEN_STATUS': {
        await powerService.updateLockScreenStatus(formatLockScreenStatus(effect.status));
        break;
      }

      case 'HANDLE_PROTECTED_LID_OPEN': {
        await powerService.handleProtectedLidOpen();
        break;
      }

      case 'RUN_TEARDOWN': {
        const res = await powerService.teardown({
          reason: effect.reason,
          suspendRequested: effect.suspendRequested,
          powerAction: effect.powerAction || 'suspend',
          trackedPlayers: effect.trackedPlayers,
          lidIsClosed: sessionState.lidIsClosed,
          lockOnLidClose: settingsStore.get().lockOnLidClose
        });
        return {
          type: 'TEARDOWN_COMPLETED',
          suspended: Boolean(res.suspended && !res.dryRun)
        };
      }

      case 'EMERGENCY_RESTORE_FOR_SLEEP': {
        await powerService.emergencyCleanup({ handleClosedLid: false });
        break;
      }

      case 'POST_RESUME_RECOVER_AND_REFRESH': {
        await powerService.emergencyCleanup({ handleClosedLid: false });
        await Promise.all([
          mediaService.refresh(),
          platform.upower.refresh()
        ]);
        temperatureService.sampleOnce({ countCriticalSample: false });
        const lidState = lidService.getState();
        sessionState = { ...sessionState, lidIsClosed: Boolean(lidState.lidIsClosed) };
        emitSnapshot();
        break;
      }

      default:
        break;
    }
  }

  async function processEvent(event) {
    const prevStatus = sessionState.status;
    const result = transition(sessionState, event, getSessionConfig());
    sessionState = result.state;
    if (prevStatus !== sessionState.status) {
      logger?.info(`Session transition: ${prevStatus} -> ${sessionState.status}`, {
        event: event.type,
        reason: event.reason || null
      });
    }
    emitSnapshot();
    for (const effect of result.effects) {
      const followUp = await executeEffect(effect);
      if (followUp) {
        await processEvent(followUp);
      }
    }
  }

  function dispatch(event) {
    queue = queue.then(() => processEvent(event));
    return queue;
  }

  function wireListeners() {
    mediaService.on('change', (snap) => {
      setDegraded('media', null);
      dispatch({
        type: 'MEDIA_UPDATED',
        playingPlayerIds: snap.playingPlayers.map((p) => p.id),
        allPlayerIds: snap.players.map((p) => p.id),
        now: Date.now()
      }).catch(() => {});
    });
    mediaService.on('degraded', (info) => setDegraded('media', info?.reason || 'Media monitor degraded'));

    lidService.on('lid-change', (evt) => {
      dispatch({
        type: 'LID_CHANGED',
        lidIsClosed: Boolean(evt.lidIsClosed)
      }).catch(() => {});
    });
    lidService.on('prepare-for-sleep', (evt) => {
      dispatch({
        type: 'PREPARE_FOR_SLEEP',
        start: Boolean(evt.start)
      }).catch(() => {});
    });
    lidService.on('degraded', (info) => setDegraded('lid', info?.reason || 'Lid/logind monitor degraded'));

    batteryService.on('update', () => {
      if (windowVisible || !sessionState.lidIsClosed) {
        emitSnapshot();
      }
    });
    batteryService.on('warning', (snap) => {
      notify(
        'Low battery warning',
        `Battery at ${snap.percentage}% on battery power (critical threshold ${settingsStore.get().batteryCriticalPct}%).`,
        'normal'
      );
    });
    batteryService.on('critical', (snap) => {
      logger?.warn('Critical battery confirmed; ending session', snap);
      dispatch({
        type: 'END_TRIGGER',
        reason: END_TRIGGERS.CRITICAL_BATTERY
      }).catch(() => {});
    });

    temperatureService.on('update', () => {
      if (windowVisible || !sessionState.lidIsClosed) {
        emitSnapshot();
      }
    });
    temperatureService.on('degraded', (info) => setDegraded('temperature', info?.reason || 'Sensor unavailable'));
    temperatureService.on('warning', (snap) => {
      notify(
        'High CPU temperature warning',
        `CPU temperature reached ${snap.celsius} °C.`,
        'normal'
      );
    });
    temperatureService.on('critical', (snap) => {
      logger?.warn('Critical CPU temperature confirmed; ending session', snap);
      dispatch({
        type: 'END_TRIGGER',
        reason: END_TRIGGERS.CRITICAL_TEMPERATURE
      }).catch(() => {});
    });

    if (typeof platform.screensaver?.on === 'function') {
      platform.screensaver.on('active-changed', ({ active, justLockedByUs }) => {
        if (
          active &&
          !justLockedByUs &&
          (sessionState.status === STATES.LISTENING || sessionState.status === STATES.GRACE)
        ) {
          powerService.updateLockScreenStatus(formatLockScreenStatus(sessionState.status)).catch(() => {});
        }
      });
    }
  }

  async function start() {
    const dryRun = platform.runner.isDryRun();
    // Section 10: On every launch, run crash recovery first.
    const rec = await platform.recovery.restoreAndVerify({
      dryRun,
      handleClosedLidOnRecovery: !dryRun
    });
    if (rec.needed) {
      logger?.warn('Launch crash recovery ran', rec);
      if (rec.ok) {
        notify('Recovered settings', 'Restored original lid settings from a previous unclean exit.');
      } else {
        notify('Recovery error', rec.error || 'Could not restore original lid settings.', 'critical');
      }
    }

    wireListeners();
    platform.screensaver?.startMonitor?.();

    const [mediaSnap, lidSnap] = await Promise.all([
      mediaService.start(),
      lidService.start(),
      batteryService.start()
    ]);
    temperatureService.sampleOnce({ countCriticalSample: false });

    sessionState = createInitialState(Boolean(lidSnap?.lidIsClosed));
    emitSnapshot();

    if (mediaSnap.anyPlaying && settingsStore.get().autoActivate) {
      await dispatch({
        type: 'MEDIA_UPDATED',
        playingPlayerIds: mediaSnap.playingPlayers.map((p) => p.id),
        allPlayerIds: mediaSnap.players.map((p) => p.id),
        now: Date.now()
      });
    }

    return buildPublicSnapshot();
  }

  async function finishAndSleep() {
    await dispatch({
      type: 'END_TRIGGER',
      reason: END_TRIGGERS.FINISH_AND_SLEEP,
      forceSuspend: true
    });
    return buildPublicSnapshot();
  }

  async function stopListening() {
    await dispatch({
      type: 'END_TRIGGER',
      reason: END_TRIGGERS.MANUAL_STOP
    });
    return buildPublicSnapshot();
  }

  function updateSettings(partial) {
    const updated = settingsStore.save(partial);
    emitSnapshot();
    if (sessionState.status === STATES.GRACE) {
      dispatch({ type: 'SETTINGS_UPDATED', now: Date.now() }).catch(() => {});
    }
    // Re-evaluate auto-activate immediately if turned on while music is playing
    if (updated.autoActivate && sessionState.status === STATES.IDLE) {
      const snap = mediaService.getSnapshot();
      if (snap.anyPlaying) {
        dispatch({
          type: 'MEDIA_UPDATED',
          playingPlayerIds: snap.playingPlayers.map((p) => p.id),
          now: Date.now()
        }).catch(() => {});
      }
    }
    return updated;
  }

  async function shutdown() {
    debounceTimer = clearTimer(debounceTimer);
    idleTimeoutTimer = clearTimer(idleTimeoutTimer);
    lidClosedPauseTimer = clearTimer(lidClosedPauseTimer);
    uiTempTimer = clearIntervalRef(uiTempTimer);
    stopSafetySampling();
    stopDisplayReassert();

    if (
      sessionState.status === STATES.ARMING ||
      sessionState.status === STATES.LISTENING ||
      sessionState.status === STATES.GRACE
    ) {
      await dispatch({
        type: 'END_TRIGGER',
        reason: END_TRIGGERS.QUIT
      });
    } else if (platform.recovery.hasPendingRecovery()) {
      await powerService.emergencyCleanup({
        handleClosedLid: !platform.runner.isDryRun()
      });
    }

    batteryService.stop();
    lidService.stop();
    mediaService.stop();
    platform.screensaver?.stopMonitor?.();
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    shutdown,
    dispatch,
    finishAndSleep,
    stopListening,
    updateSettings,
    setWindowVisible,
    getSnapshot: buildPublicSnapshot,
    getRawState: () => ({ ...sessionState })
  };
}

module.exports = {
  createCoordinator
};
