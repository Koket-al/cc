'use strict';

const { EventEmitter } = require('node:events');
const { gdbusCall, createGdbusMonitor } = require('./gdbus');

const LOGIND_DEST = 'org.freedesktop.login1';
const LOGIND_PATH = '/org/freedesktop/login1';
const LOGIND_IFACE = 'org.freedesktop.login1.Manager';

/**
 * Adapter for systemd-logind (`PrepareForSleep` and `LidClosed` cross-check).
 * @param {{
 *   runner: { exec: Function, spawnLongRunning: Function },
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function }
 * }} options
 */
function createLogindAdapter({ runner, logger }) {
  const emitter = new EventEmitter();
  const monitor = createGdbusMonitor({
    runner,
    bus: 'system',
    dest: LOGIND_DEST,
    objectPath: LOGIND_PATH
  });

  let started = false;

  async function getLidClosed() {
    const res = await gdbusCall({
      runner,
      bus: 'system',
      dest: LOGIND_DEST,
      objectPath: LOGIND_PATH,
      method: 'org.freedesktop.DBus.Properties.Get',
      args: [LOGIND_IFACE, 'LidClosed']
    });
    if (!res.ok) {
      return { ok: false, lidClosed: null, error: res.stderr || res.error?.message };
    }
    return { ok: true, lidClosed: Boolean(res.value) };
  }

  monitor.on('signal', (sig) => {
    if (sig.interfaceName === LOGIND_IFACE && sig.signalName === 'PrepareForSleep') {
      const startSleep = Boolean(sig.args);
      emitter.emit('prepare-for-sleep', { start: startSleep });
      return;
    }
    if (sig.signalName === 'PropertiesChanged' && sig.args && typeof sig.args === 'object') {
      // Tuple: [iface, changedDict, invalidated]
      const changed = Array.isArray(sig.args) ? sig.args[1] : null;
      if (changed && Object.prototype.hasOwnProperty.call(changed, 'LidClosed')) {
        emitter.emit('lid-closed', { lidClosed: Boolean(changed.LidClosed) });
      }
    }
  });

  monitor.on('error', (err) => {
    logger?.warn('logind monitor error', { error: err.message });
    emitter.emit('degraded', { reason: err.message });
  });

  monitor.on('exit', (info) => {
    if (started) {
      logger?.warn('logind monitor exited unexpectedly', info);
      emitter.emit('degraded', { reason: `logind monitor exited (${info.code ?? info.signal})` });
    }
  });

  async function start() {
    if (started) return getLidClosed();
    started = true;
    monitor.start();
    return getLidClosed();
  }

  function stop() {
    started = false;
    monitor.stop();
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop,
    getLidClosed
  };
}

module.exports = {
  createLogindAdapter
};

