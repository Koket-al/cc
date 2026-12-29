'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { STATES, END_TRIGGERS, createInitialState, transition } = require('../src/core/session');

const DEFAULT_CFG = {
  autoActivate: true,
  playbackDebounceMs: 3000,
  idleTimeoutMs: 15 * 60 * 1000,
  lockOnLidClose: true,
  displayOffOnLidClose: true
};

test('Idle -> Arming -> Listening via 3s playback debounce; ignores brief flicker', () => {
  let state = createInitialState(false);

  // Playback starts at t=1000
  let res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: ['brave.instance100'], now: 1000 }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.IDLE);
  assert.equal(state.debounceStartedAt, 1000);
  assert.equal(res.effects[0].type, 'SCHEDULE_DEBOUNCE');

  // Flicker pause at t=2000 cancels debounce
  res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 2000 }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.IDLE);
  assert.equal(state.debounceStartedAt, null);
  assert.equal(res.effects[0].type, 'CANCEL_DEBOUNCE');

  // Stale debounce callback does nothing
  res = transition(state, { type: 'DEBOUNCE_ELAPSED', playingPlayerIds: ['brave.instance100'], now: 4000 }, DEFAULT_CFG);
  assert.equal(res.state.status, STATES.IDLE);

  // Playback resumes at t=5000 and stays active past 3000ms
  res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: ['brave.instance100'], now: 5000 }, DEFAULT_CFG);
  state = res.state;
  res = transition(state, { type: 'DEBOUNCE_ELAPSED', playingPlayerIds: ['brave.instance100'], now: 8000 }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.ARMING);
  assert.equal(state.protected, false);
  assert.deepEqual(state.trackedPlayers, ['brave.instance100']);
  assert.equal(res.effects[0].type, 'ARM_PROTECTION');

  // Arm verification succeeds -> Listening
  res = transition(state, { type: 'ARM_SUCCEEDED', playingPlayerIds: ['brave.instance100'], now: 8100 }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.LISTENING);
  assert.equal(state.protected, true);
  assert.ok(res.effects.some((e) => e.type === 'START_SAFETY_SAMPLING'));
});

test('Auto-activate off prevents Idle -> Arming on playback', () => {
  const state = createInitialState(false);
  const res = transition(
    state,
    { type: 'MEDIA_UPDATED', playingPlayerIds: ['brave.instance100'], now: 1000 },
    { ...DEFAULT_CFG, autoActivate: false }
  );
  assert.equal(res.state.status, STATES.IDLE);
  assert.deepEqual(res.effects, []);
});

test('Fail closed: ARM_FAILED returns to Idle with Not protected notice', () => {
  let state = createInitialState(false);
  state = transition(state, { type: 'MANUAL_ACTIVATE', playingPlayerIds: ['vlc.instance1'], now: 100 }, DEFAULT_CFG).state;
  assert.equal(state.status, STATES.ARMING);

  const res = transition(state, { type: 'ARM_FAILED', reason: 'gsettings read-back mismatch' }, DEFAULT_CFG);
  assert.equal(res.state.status, STATES.IDLE);
  assert.equal(res.state.protected, false);
  assert.equal(res.state.armFailureReason, 'gsettings read-back mismatch');
  assert.equal(res.effects[0].type, 'NOTIFY_ARM_FAILED');
});

test('Listening <-> Grace absorbs pauses and finishes on 15m idle timeout', () => {
  let state = {
    ...createInitialState(false),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['brave.instance100']
  };

  // Pause -> Grace
  let res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 10000 }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.GRACE);
  assert.equal(state.protected, true);
  assert.equal(res.effects[0].type, 'SCHEDULE_IDLE_TIMEOUT');
  assert.equal(res.effects[0].delayMs, DEFAULT_CFG.idleTimeoutMs);

  // Resume within Grace -> back to Listening, cancels timeout, tracks second player
  res = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: ['rhythmbox'], now: 20000 }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.LISTENING);
  assert.deepEqual(state.trackedPlayers, ['brave.instance100', 'rhythmbox']);
  assert.equal(res.effects[0].type, 'CANCEL_IDLE_TIMEOUT');

  // Pause again -> Grace -> Idle timeout elapses (lid open => no suspend)
  state = transition(state, { type: 'MEDIA_UPDATED', playingPlayerIds: [], now: 30000 }, DEFAULT_CFG).state;
  res = transition(state, { type: 'IDLE_TIMEOUT_ELAPSED', now: 30000 + DEFAULT_CFG.idleTimeoutMs }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.FINISHING);
  assert.equal(state.suspendRequested, false);
  const teardown = res.effects.find((e) => e.type === 'RUN_TEARDOWN');
  assert.equal(teardown.reason, END_TRIGGERS.IDLE_TIMEOUT);
  assert.equal(teardown.suspendRequested, false);

  res = transition(state, { type: 'TEARDOWN_COMPLETED', suspended: false }, DEFAULT_CFG);
  assert.equal(res.state.status, STATES.IDLE);
});

test('Lid close/open while Idle does nothing; while Listening locks & turns display off/on', () => {
  // Idle: lid close does nothing
  let idle = createInitialState(false);
  let res = transition(idle, { type: 'LID_CHANGED', lidIsClosed: true }, DEFAULT_CFG);
  assert.equal(res.state.lidIsClosed, true);
  assert.deepEqual(res.effects, []);

  // Listening: lid close emits lock + DPMS off + 30s reassert
  let listening = { ...createInitialState(false), status: STATES.LISTENING, protected: true };
  res = transition(listening, { type: 'LID_CHANGED', lidIsClosed: true }, DEFAULT_CFG);
  listening = res.state;
  assert.equal(listening.lidIsClosed, true);
  assert.ok(res.effects.some((e) => e.type === 'HANDLE_PROTECTED_LID_CLOSE' && e.lock && e.displayOff));
  assert.ok(res.effects.some((e) => e.type === 'START_DISPLAY_REASSERT'));

  // Listening: lid open stops reassert and wakes display (no unlock)
  res = transition(listening, { type: 'LID_CHANGED', lidIsClosed: false }, DEFAULT_CFG);
  assert.equal(res.state.lidIsClosed, false);
  assert.ok(res.effects.some((e) => e.type === 'STOP_DISPLAY_REASSERT'));
  assert.ok(res.effects.some((e) => e.type === 'HANDLE_PROTECTED_LID_OPEN'));
});

test('Invariant 6: Ending session for ANY trigger while lid is closed requests suspend', () => {
  for (const reason of [
    END_TRIGGERS.IDLE_TIMEOUT,
    END_TRIGGERS.CRITICAL_BATTERY,
    END_TRIGGERS.CRITICAL_TEMPERATURE,
    END_TRIGGERS.MANUAL_STOP,
    END_TRIGGERS.QUIT,
    END_TRIGGERS.FINISH_AND_SLEEP
  ]) {
    const state = {
      ...createInitialState(true),
      status: STATES.GRACE,
      protected: true,
      trackedPlayers: ['brave.instance100']
    };
    const res = transition(state, { type: 'END_TRIGGER', reason }, DEFAULT_CFG);
    assert.equal(res.state.status, STATES.FINISHING, `reason=${reason}`);
    assert.equal(res.state.suspendRequested, true, `reason=${reason} must suspend when lid closed`);
    const teardown = res.effects.find((e) => e.type === 'RUN_TEARDOWN');
    assert.equal(teardown.suspendRequested, true);
  }
});

test('Finish & Shut Down / Sleep transitions Finishing -> Suspending -> Idle on resume', () => {
  let state = {
    ...createInitialState(false),
    status: STATES.LISTENING,
    protected: true,
    trackedPlayers: ['spotify.instance99']
  };
  let res = transition(state, { type: 'END_TRIGGER', reason: END_TRIGGERS.FINISH_AND_SLEEP }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.FINISHING);
  assert.equal(state.suspendRequested, true);
  assert.equal(state.powerAction, 'shutdown');

  res = transition(state, { type: 'TEARDOWN_COMPLETED', suspended: true }, DEFAULT_CFG);
  state = res.state;
  assert.equal(state.status, STATES.SUSPENDING);

  res = transition(state, { type: 'PREPARE_FOR_SLEEP', start: false }, DEFAULT_CFG);
  assert.equal(res.state.status, STATES.IDLE);
  assert.ok(res.effects.some((e) => e.type === 'POST_RESUME_RECOVER_AND_REFRESH'));
});

test('External PrepareForSleep(true) triggers emergency restore and enters Suspending', () => {
  const state = {
    ...createInitialState(false),
    status: STATES.LISTENING,
    protected: true
  };
  const res = transition(state, { type: 'PREPARE_FOR_SLEEP', start: true }, DEFAULT_CFG);
  assert.equal(res.state.status, STATES.SUSPENDING);
  assert.equal(res.state.protected, false);
  assert.ok(res.effects.some((e) => e.type === 'EMERGENCY_RESTORE_FOR_SLEEP'));
});

