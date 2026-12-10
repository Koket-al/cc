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
  MANUAL_STOP: 'manual-stop',
  QUIT: 'quit'
});

function uniqueStrings(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((s) => typeof s === 'string' && s.length > 0))];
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
    lidIsClosed: Boolean(lidIsClosed),
    finishReason: null,
    suspendRequested: false
  };
}

function transitionToFinishing(state, reason, forceSuspend = false) {
  const shouldSuspend =
    reason === END_TRIGGERS.FINISH_AND_SLEEP ||
    Boolean(forceSuspend) ||
    Boolean(state.lidIsClosed);

  const effects = [
    { type: 'CANCEL_DEBOUNCE' },
    { type: 'CANCEL_IDLE_TIMEOUT' },
    { type: 'STOP_SAFETY_SAMPLING' },
    { type: 'STOP_DISPLAY_REASSERT' },
    {
      type: 'RUN_TEARDOWN',
      reason,
      suspendRequested: shouldSuspend,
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
      finishReason: reason,
      suspendRequested: shouldSuspend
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
 *   lockOnLidClose?: boolean,
 *   displayOffOnLidClose?: boolean
 * }} [config]
 */
function transition(state, event, config = {}) {
  const autoActivate = config.autoActivate !== false;
  const playbackDebounceMs = config.playbackDebounceMs ?? 3000;
  const idleTimeoutMs = config.idleTimeoutMs ?? 15 * 60 * 1000;
  const lockOnLidClose = config.lockOnLidClose !== false;
  const displayOffOnLidClose = config.displayOffOnLidClose !== false;
  const now = typeof event.now === 'number' ? event.now : Date.now();

  switch (event.type) {
    case 'MEDIA_UPDATED': {
      const playingIds = uniqueStrings(event.playingPlayerIds);

      if (state.status === STATES.IDLE) {
        if (!autoActivate || playingIds.length === 0) {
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
        return {
          state: {
            ...state,
            status: STATES.GRACE,
            graceStartedAt: now
          },
          effects: [{ type: 'SCHEDULE_IDLE_TIMEOUT', delayMs: idleTimeoutMs }]
        };
      }

      if (state.status === STATES.GRACE) {
        if (playingIds.length > 0) {
          return {
            state: {
              ...state,
              status: STATES.LISTENING,
              graceStartedAt: null,
              trackedPlayers: uniqueStrings([...state.trackedPlayers, ...playingIds])
            },
            effects: [{ type: 'CANCEL_IDLE_TIMEOUT' }]
          };
        }
        return { state, effects: [] };
      }

      return { state, effects: [] };
    }

    case 'DEBOUNCE_ELAPSED': {
      if (state.status !== STATES.IDLE || !autoActivate) {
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
      const nextStatus = anyPlaying ? STATES.LISTENING : STATES.GRACE;

      const effects = [{ type: 'START_SAFETY_SAMPLING' }];
      if (!anyPlaying) {
        effects.push({ type: 'SCHEDULE_IDLE_TIMEOUT', delayMs: idleTimeoutMs });
      }
      if (state.lidIsClosed) {
        effects.push({
          type: 'HANDLE_PROTECTED_LID_CLOSE',
          lock: lockOnLidClose,
          displayOff: displayOffOnLidClose
        });
        if (displayOffOnLidClose) {
          effects.push({ type: 'START_DISPLAY_REASSERT' });
        }
      }

      return {
        state: {
          ...state,
          status: nextStatus,
          protected: true,
          armFailureReason: null,
          trackedPlayers: tracked,
          graceStartedAt: anyPlaying ? null : now
        },
        effects
      };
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
      return transitionToFinishing(state, END_TRIGGERS.IDLE_TIMEOUT, false);
    }

    case 'END_TRIGGER': {
      const reason = event.reason || END_TRIGGERS.MANUAL_STOP;
      if (
        state.status === STATES.ARMING ||
        state.status === STATES.LISTENING ||
        state.status === STATES.GRACE
      ) {
        return transitionToFinishing(state, reason, Boolean(event.forceSuspend));
      }
      if (state.status === STATES.IDLE && reason === END_TRIGGERS.FINISH_AND_SLEEP) {
        return transitionToFinishing(state, reason, true);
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
      const nextState = { ...state, lidIsClosed: nextClosed };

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
          return { state: nextState, effects };
        }
        return {
          state: nextState,
          effects: [
            { type: 'STOP_DISPLAY_REASSERT' },
            { type: 'HANDLE_PROTECTED_LID_OPEN' }
          ]
        };
      }

      return { state: nextState, effects: [] };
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
              graceStartedAt: null
            },
            effects: [
              { type: 'CANCEL_DEBOUNCE' },
              { type: 'CANCEL_IDLE_TIMEOUT' },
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
  createInitialState,
  transition
};

