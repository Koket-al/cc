'use strict';

const STATES = Object.freeze({
  IDLE: 'Idle',
  ARMING: 'Arming',
  LISTENING: 'Listening',
  GRACE: 'Grace',
  FINISHING: 'Finishing',
  SUSPENDING: 'Suspending'
});

const END_TRIGGERS = Object.freeze({
  FINISH_AND_SLEEP: 'finish-and-sleep',
  CRITICAL_BATTERY: 'critical-battery',
  CRITICAL_TEMPERATURE: 'critical-temperature',
  IDLE_TIMEOUT: 'idle-timeout',
  LID_CLOSED_PAUSE_TIMEOUT: 'lid-closed-pause-timeout',
  MANUAL_STOP: 'manual-stop',
  QUIT: 'quit'
});

function uniqueStrings(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((s) => typeof s === 'string' && s.length > 0))];
}

/**
 * Compute the effective lid-closed pause timeout in ms.
 * Returns 0 when disabled (`lidClosedPauseTimeoutMs === 0`), otherwise the
 * smaller of `lidClosedPauseTimeoutMs` and `idleTimeoutMs`.
 *
 * @param {{ idleTimeoutMs?: number, lidClosedPauseTimeoutMs?: number }} config
 * @returns {number}
 */
function getEffectiveLidClosedPauseMs(config = {}) {
  const idleTimeoutMs = config.idleTimeoutMs ?? 20 * 60 * 1000;
  const pauseMs = config.lidClosedPauseTimeoutMs ?? 20 * 60 * 1000;
  if (pauseMs <= 0) {
    return 0;
  }
  return Math.min(pauseMs, idleTimeoutMs);
}

/**
 * Create the initial pure session state.
 * @param {boolean} [lidIsClosed=false]
 */
function createInitialState(lidIsClosed = false) {
  return {
    status: STATES.IDLE,
    protected: false,
    armFailureReason: null,
    trackedPlayers: [],
    debounceStartedAt: null,
    graceStartedAt: null,
    lidClosedPauseStartedAt: null,
    lidIsClosed: Boolean(lidIsClosed),
    finishReason: null,
    suspendRequested: false,
    powerAction: 'suspend'
  };
}

function enterGrace(state, now, config, extraEffects = []) {
  const idleTimeoutMs = config.idleTimeoutMs ?? 20 * 60 * 1000;
  const effectivePauseMs = getEffectiveLidClosedPauseMs(config);
  const startLidPause = Boolean(state.lidIsClosed && effectivePauseMs > 0);
  const effects = [
    ...extraEffects,
    { type: 'SCHEDULE_IDLE_TIMEOUT', delayMs: idleTimeoutMs }
  ];
  if (startLidPause) {
    effects.push({
      type: 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT',
      delayMs: effectivePauseMs
    });
  }
  if (state.lidIsClosed) {
    effects.push({ type: 'UPDATE_LOCK_SCREEN_STATUS', status: STATES.GRACE });
  }
  return {
    state: {
      ...state,
      status: STATES.GRACE,
      graceStartedAt: now,
      lidClosedPauseStartedAt: startLidPause ? now : null
    },
    effects
  };
}

function transitionToFinishing(state, reason, forceSuspend = false, powerAction = 'suspend') {
  const shouldSuspend =
    reason === END_TRIGGERS.FINISH_AND_SLEEP ||
    Boolean(forceSuspend) ||
    Boolean(state.lidIsClosed);

  const effects = [
    { type: 'CANCEL_DEBOUNCE' },
    { type: 'CANCEL_IDLE_TIMEOUT' },
    { type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' },
    { type: 'STOP_SAFETY_SAMPLING' },
    { type: 'STOP_DISPLAY_REASSERT' },
    {
      type: 'RUN_TEARDOWN',
      reason,
      suspendRequested: shouldSuspend,
      powerAction,
      trackedPlayers: [...state.trackedPlayers]
    }
  ];

  return {
    state: {
      ...state,
      status: STATES.FINISHING,
      protected: false,
      debounceStartedAt: null,
      graceStartedAt: null,
      lidClosedPauseStartedAt: null,
      finishReason: reason,
      suspendRequested: shouldSuspend,
      powerAction
    },
    effects
  };
}

/**
 * Pure session state machine: `(state, event, config) => { state, effects }`.
 * Performs zero I/O or timers so every transition is deterministically testable.
 *
 * @param {ReturnType<typeof createInitialState>} state
 * @param {{ type: string, [key: string]: any }} event
 * @param {{
 *   autoActivate?: boolean,
 *   playbackDebounceMs?: number,
 *   idleTimeoutMs?: number,
 *   lidClosedPauseTimeoutMs?: number,
 *   lockOnLidClose?: boolean,
 *   displayOffOnLidClose?: boolean
 * }} [config]
 */
function transition(state, event, config = {}) {
  const autoActivate = config.autoActivate !== false;
  const playbackDebounceMs = config.playbackDebounceMs ?? 3000;
  const lockOnLidClose = config.lockOnLidClose !== false;
  const displayOffOnLidClose = config.displayOffOnLidClose !== false;
  const now = typeof event.now === 'number' ? event.now : Date.now();

  switch (event.type) {
    case 'MEDIA_UPDATED': {
      const playingIds = uniqueStrings(event.playingPlayerIds);

      if (state.status === STATES.IDLE) {
        // Never start/arm Listening Mode while the lid is already closed
        if (!autoActivate || state.lidIsClosed || playingIds.length === 0) {
          if (state.debounceStartedAt !== null) {
            return {
              state: { ...state, debounceStartedAt: null },
              effects: [{ type: 'CANCEL_DEBOUNCE' }]
            };
          }
          return { state, effects: [] };
        }

        if (state.debounceStartedAt === null) {
          return {
            state: { ...state, debounceStartedAt: now, armFailureReason: null },
            effects: [{ type: 'SCHEDULE_DEBOUNCE', delayMs: playbackDebounceMs }]
          };
        }

        if (now - state.debounceStartedAt >= playbackDebounceMs) {
          return {
            state: {
              ...state,
              status: STATES.ARMING,
              protected: false,
              armFailureReason: null,
              trackedPlayers: playingIds,
              debounceStartedAt: null
            },
            effects: [{ type: 'CANCEL_DEBOUNCE' }, { type: 'ARM_PROTECTION' }]
          };
        }
        return { state, effects: [] };
      }

      if (state.status === STATES.ARMING) {
        if (playingIds.length > 0) {
          return {
            state: {
              ...state,
              trackedPlayers: uniqueStrings([...state.trackedPlayers, ...playingIds])
            },
            effects: []
          };
        }
        return { state, effects: [] };
      }

      if (state.status === STATES.LISTENING) {
        if (playingIds.length > 0) {
          return {
            state: {
              ...state,
              trackedPlayers: uniqueStrings([...state.trackedPlayers, ...playingIds])
            },
            effects: []
          };
        }
        return enterGrace(state, now, config);
      }

      if (state.status === STATES.GRACE) {
        if (playingIds.length > 0) {
          const effects = [
            { type: 'CANCEL_IDLE_TIMEOUT' },
            { type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' }
          ];
          if (state.lidIsClosed) {
            effects.push({ type: 'UPDATE_LOCK_SCREEN_STATUS', status: STATES.LISTENING });
          }
          return {
            state: {
              ...state,
              status: STATES.LISTENING,
              graceStartedAt: null,
              lidClosedPauseStartedAt: null,
              trackedPlayers: uniqueStrings([...state.trackedPlayers, ...playingIds])
            },
            effects
          };
        }
        return { state, effects: [] };
      }

      return { state, effects: [] };
    }

    case 'DEBOUNCE_ELAPSED': {
      if (state.status !== STATES.IDLE || !autoActivate || state.lidIsClosed) {
        return { state, effects: [] };
      }
      const playingIds = uniqueStrings(event.playingPlayerIds);
      if (playingIds.length === 0 || state.debounceStartedAt === null) {
        return {
          state: { ...state, debounceStartedAt: null },
          effects: []
        };
      }
      if (now - state.debounceStartedAt < playbackDebounceMs) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          status: STATES.ARMING,
          protected: false,
          armFailureReason: null,
          trackedPlayers: playingIds,
          debounceStartedAt: null
        },
        effects: [{ type: 'ARM_PROTECTION' }]
      };
    }

    case 'MANUAL_ACTIVATE': {
      if (state.status !== STATES.IDLE) {
        return { state, effects: [] };
      }
      const playingIds = uniqueStrings(event.playingPlayerIds);
      return {
        state: {
          ...state,
          status: STATES.ARMING,
          protected: false,
          armFailureReason: null,
          trackedPlayers: playingIds,
          debounceStartedAt: null
        },
        effects: [{ type: 'CANCEL_DEBOUNCE' }, { type: 'ARM_PROTECTION' }]
      };
    }

    case 'ARM_SUCCEEDED': {
      if (state.status !== STATES.ARMING) {
        return { state, effects: [] };
      }
      const playingIds = uniqueStrings(event.playingPlayerIds);
      const tracked = uniqueStrings([...state.trackedPlayers, ...playingIds]);
      const anyPlaying = playingIds.length > 0;

      const baseEffects = [{ type: 'START_SAFETY_SAMPLING' }];
      if (state.lidIsClosed) {
        baseEffects.push({
          type: 'HANDLE_PROTECTED_LID_CLOSE',
          lock: lockOnLidClose,
          displayOff: displayOffOnLidClose
        });
        if (displayOffOnLidClose) {
          baseEffects.push({ type: 'START_DISPLAY_REASSERT' });
        }
      }

      const armedBase = {
        ...state,
        protected: true,
        armFailureReason: null,
        trackedPlayers: tracked
      };

      if (anyPlaying) {
        return {
          state: {
            ...armedBase,
            status: STATES.LISTENING,
            graceStartedAt: null,
            lidClosedPauseStartedAt: null
          },
          effects: baseEffects
        };
      }

      return enterGrace(armedBase, now, config, baseEffects);
    }

    case 'ARM_FAILED': {
      if (state.status !== STATES.ARMING) {
        return { state, effects: [] };
      }
      const reason = String(event.reason || 'Protection verification failed');
      return {
        state: {
          ...createInitialState(state.lidIsClosed),
          armFailureReason: reason
        },
        effects: [{ type: 'NOTIFY_ARM_FAILED', reason }]
      };
    }

    case 'IDLE_TIMEOUT_ELAPSED': {
      if (state.status !== STATES.GRACE) {
        return { state, effects: [] };
      }
      const action = state.lidIsClosed
        ? (config.lidClosedPauseAction === 'suspend' ? 'suspend' : 'shutdown')
        : 'suspend';
      return transitionToFinishing(state, END_TRIGGERS.IDLE_TIMEOUT, false, action);
    }

    case 'LID_CLOSED_PAUSE_TIMEOUT_ELAPSED': {
      if (
        state.status !== STATES.GRACE ||
        !state.lidIsClosed ||
        getEffectiveLidClosedPauseMs(config) <= 0
      ) {
        return { state, effects: [] };
      }
      const action = config.lidClosedPauseAction === 'suspend' ? 'suspend' : 'shutdown';
      return transitionToFinishing(state, END_TRIGGERS.LID_CLOSED_PAUSE_TIMEOUT, true, action);
    }

    case 'END_TRIGGER': {
      const reason = event.reason || END_TRIGGERS.MANUAL_STOP;
      const finishAction =
        reason === END_TRIGGERS.FINISH_AND_SLEEP
          ? (config.finishPowerAction === 'suspend' ? 'suspend' : 'shutdown')
          : 'suspend';
      if (
        state.status === STATES.ARMING ||
        state.status === STATES.LISTENING ||
        state.status === STATES.GRACE
      ) {
        return transitionToFinishing(state, reason, Boolean(event.forceSuspend), finishAction);
      }
      if (state.status === STATES.IDLE && reason === END_TRIGGERS.FINISH_AND_SLEEP) {
        return transitionToFinishing(state, reason, true, finishAction);
      }
      return { state, effects: [] };
    }

    case 'TEARDOWN_COMPLETED': {
      if (state.status !== STATES.FINISHING) {
        return { state, effects: [] };
      }
      if (state.suspendRequested && event.suspended) {
        return {
          state: {
            ...state,
            status: STATES.SUSPENDING,
            protected: false
          },
          effects: []
        };
      }
      return {
        state: createInitialState(state.lidIsClosed),
        effects: []
      };
    }

    case 'LID_CHANGED': {
      const nextClosed = Boolean(event.lidIsClosed);
      const changed = nextClosed !== state.lidIsClosed;
      let nextState = { ...state, lidIsClosed: nextClosed };

      if (!changed) {
        return { state: nextState, effects: [] };
      }

      if (state.status === STATES.LISTENING || state.status === STATES.GRACE) {
        if (nextClosed) {
          const effects = [
            {
              type: 'HANDLE_PROTECTED_LID_CLOSE',
              lock: lockOnLidClose,
              displayOff: displayOffOnLidClose
            }
          ];
          if (displayOffOnLidClose) {
            effects.push({ type: 'START_DISPLAY_REASSERT' });
          }
          const effectivePauseMs = getEffectiveLidClosedPauseMs(config);
          if (state.status === STATES.GRACE && effectivePauseMs > 0) {
            nextState = { ...nextState, lidClosedPauseStartedAt: now };
            effects.push({
              type: 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT',
              delayMs: effectivePauseMs
            });
          }
          return { state: nextState, effects };
        }

        const effects = [
          { type: 'STOP_DISPLAY_REASSERT' },
          { type: 'HANDLE_PROTECTED_LID_OPEN' }
        ];
        if (state.status === STATES.GRACE && state.lidClosedPauseStartedAt !== null) {
          nextState = { ...nextState, lidClosedPauseStartedAt: null };
          effects.push({ type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' });
        }
        return { state: nextState, effects };
      }

      return { state: nextState, effects: [] };
    }

    case 'SETTINGS_UPDATED': {
      if (state.status !== STATES.GRACE || !state.lidIsClosed) {
        return { state, effects: [] };
      }
      const effectivePauseMs = getEffectiveLidClosedPauseMs(config);
      if (effectivePauseMs <= 0) {
        if (state.lidClosedPauseStartedAt === null) {
          return { state, effects: [] };
        }
        return {
          state: { ...state, lidClosedPauseStartedAt: null },
          effects: [{ type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' }]
        };
      }
      const startedAt = state.lidClosedPauseStartedAt ?? now;
      const remainingMs = Math.max(0, effectivePauseMs - (now - startedAt));
      return {
        state: { ...state, lidClosedPauseStartedAt: startedAt },
        effects: [
          { type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' },
          { type: 'SCHEDULE_LID_CLOSED_PAUSE_TIMEOUT', delayMs: remainingMs }
        ]
      };
    }

    case 'PREPARE_FOR_SLEEP': {
      if (event.start) {
        if (
          state.status === STATES.ARMING ||
          state.status === STATES.LISTENING ||
          state.status === STATES.GRACE
        ) {
          return {
            state: {
              ...state,
              status: STATES.SUSPENDING,
              protected: false,
              debounceStartedAt: null,
              graceStartedAt: null,
              lidClosedPauseStartedAt: null
            },
            effects: [
              { type: 'CANCEL_DEBOUNCE' },
              { type: 'CANCEL_IDLE_TIMEOUT' },
              { type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' },
              { type: 'STOP_SAFETY_SAMPLING' },
              { type: 'STOP_DISPLAY_REASSERT' },
              { type: 'EMERGENCY_RESTORE_FOR_SLEEP' }
            ]
          };
        }
        if (state.status === STATES.FINISHING) {
          return {
            state: { ...state, status: STATES.SUSPENDING, protected: false },
            effects: []
          };
        }
        return { state, effects: [] };
      }

      // Resume from sleep (start === false): reset cleanly to Idle and re-evaluate
      const resetState = createInitialState(state.lidIsClosed);
      return {
        state: resetState,
        effects: [
          { type: 'CANCEL_DEBOUNCE' },
          { type: 'CANCEL_IDLE_TIMEOUT' },
          { type: 'CANCEL_LID_CLOSED_PAUSE_TIMEOUT' },
          { type: 'STOP_SAFETY_SAMPLING' },
          { type: 'STOP_DISPLAY_REASSERT' },
          { type: 'POST_RESUME_RECOVER_AND_REFRESH' }
        ]
      };
    }

    default:
      return { state, effects: [] };
  }
}

module.exports = {
  STATES,
  END_TRIGGERS,
  getEffectiveLidClosedPauseMs,
  createInitialState,
  transition
};
