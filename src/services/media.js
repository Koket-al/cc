'use strict';

const { EventEmitter } = require('node:events');

/**
 * Media service wrapping platform MPRIS detection.
 * Filters ignored players and emits normalized snapshots of all active players.
 *
 * @param {{
 *   mpris: {
 *     on: Function,
 *     off: Function,
 *     start: Function,
 *     stop: Function,
 *     refreshPlayers: Function,
 *     stopOrPausePlayer: Function,
 *     getPlayers: Function
 *   },
 *   getIgnoredPlayers?: () => string[],
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function }
 * }} options
 */
function createMediaService({ mpris, getIgnoredPlayers = () => [], logger }) {
  const emitter = new EventEmitter();
  let lastPlayers = [];

  function filterPlayers(players) {
    const ignored = new Set(
      (getIgnoredPlayers() || []).map((name) => String(name).trim().toLowerCase()).filter(Boolean)
    );
    if (ignored.size === 0) {
      return players;
    }
    return players.filter((p) => {
      const id = String(p.id || '').toLowerCase();
      const base = String(p.baseName || '').toLowerCase();
      const name = String(p.name || '').toLowerCase();
      return !ignored.has(id) && !ignored.has(base) && !ignored.has(name);
    });
  }

  function buildSnapshot(rawPlayers) {
    const visible = filterPlayers(rawPlayers);
    const playing = visible.filter((p) => p.status === 'Playing');
    const primary = playing[0] || visible[0] || null;
    return {
      players: visible,
      playingPlayers: playing,
      anyPlaying: playing.length > 0,
      primaryPlayer: primary
    };
  }

  function onPlayers(rawPlayers) {
    lastPlayers = rawPlayers;
    emitter.emit('change', buildSnapshot(rawPlayers));
  }

  function onDegraded(info) {
    logger?.warn('Media service degraded', info);
    emitter.emit('degraded', info);
  }

  function onError(err) {
    logger?.error('Media service error', { error: err?.message || String(err) });
    emitter.emit('error', err);
  }

  async function start() {
    mpris.on('players', onPlayers);
    mpris.on('degraded', onDegraded);
    mpris.on('error', onError);
    const initial = await mpris.start();
    lastPlayers = initial;
    return buildSnapshot(initial);
  }

  function stop() {
    mpris.off('players', onPlayers);
    mpris.off('degraded', onDegraded);
    mpris.off('error', onError);
    mpris.stop();
  }

  async function refresh() {
    const raw = await mpris.refreshPlayers();
    lastPlayers = raw;
    return buildSnapshot(raw);
  }

  async function stopOrPausePlayers(playerIds) {
    const results = [];
    for (const id of playerIds) {
      try {
        results.push(await mpris.stopOrPausePlayer(id));
      } catch (err) {
        results.push({
          playerId: id,
          ok: false,
          action: 'error',
          reason: err?.message || String(err)
        });
      }
    }
    return results;
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop,
    refresh,
    stopOrPausePlayers,
    getSnapshot: () => buildSnapshot(lastPlayers)
  };
}

module.exports = {
  createMediaService
};

