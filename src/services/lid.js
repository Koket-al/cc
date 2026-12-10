'use strict';

const { EventEmitter } = require('node:events');

/**
 * Lid & sleep/resume service combining UPower LidIsClosed with logind
 * PrepareForSleep and LidClosed cross-checks.
 *
 * @param {{
 *   upower: { on: Function, off: Function, start: Function, stop: Function, getSnapshot: Function },
 *   logind: { on: Function, off: Function, start: Function, stop: Function, getLidClosed: Function },
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function }
 * }} options
 */
function createLidService({ upower, logind, logger }) {
  const emitter = new EventEmitter();
  let state = {
    lidIsClosed: false,
    lidIsPresent: true,
    logindLidClosed: null,
    source: 'unknown'
  };

  async function onUpowerLid(evt) {
    const nextClosed = evt.lidIsClosed === true;
    const changed = nextClosed !== state.lidIsClosed;
    state = {
      ...state,
      lidIsClosed: nextClosed,
      lidIsPresent: evt.lidIsPresent !== false,
      source: evt.source || 'upower'
    };

    // Cross-check with logind when lid state changes
    if (changed) {
      try {
        const cross = await logind.getLidClosed();
        if (cross.ok) {
          state = { ...state, logindLidClosed: cross.lidClosed };
          if (cross.lidClosed !== nextClosed) {
            logger?.warn('Lid state mismatch between UPower and logind', {
              upower: nextClosed,
              logind: cross.lidClosed
            });
          }
        }
      } catch (err) {
        logger?.debug('logind LidClosed cross-check failed', { error: err.message });
      }
      emitter.emit('lid-change', { ...state });
    }
  }

  function onLogindLid(evt) {
    state = { ...state, logindLidClosed: evt.lidClosed };
    emitter.emit('logind-lid', { ...evt });
  }

  function onPrepareForSleep(evt) {
    emitter.emit('prepare-for-sleep', evt);
  }

  function onDegraded(info) {
    emitter.emit('degraded', info);
  }

  async function start() {
    upower.on('lid', onUpowerLid);
    upower.on('degraded', onDegraded);
    logind.on('lid-closed', onLogindLid);
    logind.on('prepare-for-sleep', onPrepareForSleep);
    logind.on('degraded', onDegraded);

    const [upowerSnap, logindSnap] = await Promise.all([
      upower.start(),
      logind.start()
    ]);

    state = {
      lidIsClosed: Boolean(upowerSnap?.lidIsClosed),
      lidIsPresent: upowerSnap?.lidIsPresent !== false,
      logindLidClosed: logindSnap?.ok ? logindSnap.lidClosed : null,
      source: upowerSnap?.source || 'unknown'
    };
    return { ...state };
  }

  function stop() {
    upower.off('lid', onUpowerLid);
    upower.off('degraded', onDegraded);
    logind.off('lid-closed', onLogindLid);
    logind.off('prepare-for-sleep', onPrepareForSleep);
    logind.off('degraded', onDegraded);
    upower.stop();
    logind.stop();
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop,
    getState: () => ({ ...state })
  };
}

module.exports = {
  createLidService
};

