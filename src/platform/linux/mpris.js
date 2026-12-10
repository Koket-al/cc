'use strict';

const { EventEmitter } = require('node:events');
const { gdbusCall } = require('./gdbus');
const { sanitizeText } = require('../../utils/sanitize');

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

/**
 * Parse `playerctl -l` output into unique instance IDs, skipping `playerctld`.
 * @param {string} stdout
 * @returns {string[]}
 */
function parsePlayerList(stdout) {
  const seen = new Set();
  for (const rawLine of String(stdout || '').split('\n')) {
    const id = rawLine.trim();
    if (!id || id === 'playerctld') continue;
    seen.add(id);
  }
  return [...seen];
}

/**
 * Normalize raw `org.mpris.MediaPlayer2.Player` D-Bus properties into a
 * sanitized player state object.
 * @param {string} playerId
 * @param {Record<string, any>} props
 * @param {string} [identity]
 */
function normalizeMprisPlayer(playerId, props = {}, identity = '') {
  const metadata = props.Metadata && typeof props.Metadata === 'object' ? props.Metadata : {};
  const rawArtist = metadata['xesam:artist'];
  const artistStr = Array.isArray(rawArtist) ? rawArtist.join(', ') : (rawArtist || '');
  const baseName = playerId.split('.')[0] || playerId;

  return {
    id: playerId,
    busName: `${MPRIS_PREFIX}${playerId}`,
    baseName: sanitizeText(baseName, 40),
    name: sanitizeText(identity || baseName, 60),
    status: normalizeStatus(props.PlaybackStatus),
    title: sanitizeText(metadata['xesam:title'] || '', 160),
    artist: sanitizeText(artistStr, 120),
    album: sanitizeText(metadata['xesam:album'] || '', 120),
    trackId: sanitizeText(metadata['mpris:trackid'] || '', 160),
    canControl: Boolean(props.CanControl),
    canPause: Boolean(props.CanPause),
    canPlay: Boolean(props.CanPlay)
  };
}

function normalizeStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'playing') return 'Playing';
  if (s === 'paused') return 'Paused';
  if (s === 'stopped') return 'Stopped';
  return 'Unknown';
}

/**
 * Parse key-value lines returned by `playerctl -p <id> metadata` as fallback
 * when D-Bus GetAll is unavailable.
 * @param {string} stdout
 */
function parsePlayerctlMetadataOutput(stdout) {
  const metadata = {};
  for (const rawLine of String(stdout || '').split('\n')) {
    const match = /^\S+\s+(\S+)\s*(.*)$/.exec(rawLine.trim());
    if (!match) continue;
    const [, key, value] = match;
    metadata[key] = value.trim();
  }
  return metadata;
}

/**
 * MPRIS adapter combining `playerctl -a -F` (follow mode), `dbus-monitor`
 * (`NameOwnerChanged` + MPRIS `PropertiesChanged` signals), and `gdbus call`
 * for exact capability/metadata queries. Zero polling timers.
 *
 * @param {{
 *   runner: { exec: Function, spawnLongRunning: Function },
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function }
 * }} options
 */
function createMprisAdapter({ runner, logger }) {
  const emitter = new EventEmitter();
  const identityCache = new Map();

  let playersMap = new Map();
  let followChild = null;
  let dbusMonitorChild = null;
  let started = false;
  let refreshTimer = null;
  let activeRefreshPromise = null;
  let pendingRefresh = false;

  async function listPlayerIds() {
    const res = await runner.exec('playerctl', ['-l'], { mutating: false });
    if (res.ok) {
      return { ok: true, ids: parsePlayerList(res.stdout), via: 'playerctl' };
    }
    const stderr = (res.stderr || '').trim();
    if (/no players found/i.test(stderr) || res.exitCode === 1) {
      // playerctl -l exits 1 with "No players found" when zero MPRIS players exist
      if (!res.error || res.exitCode === 1) {
        return { ok: true, ids: [], via: 'playerctl' };
      }
    }
    // Fallback to D-Bus ListNames if playerctl is missing or errored
    const busRes = await gdbusCall({
      runner,
      bus: 'session',
      dest: 'org.freedesktop.DBus',
      objectPath: '/org/freedesktop/DBus',
      method: 'org.freedesktop.DBus.ListNames'
    });
    if (busRes.ok && Array.isArray(busRes.value)) {
      const ids = busRes.value
        .filter((name) => typeof name === 'string' && name.startsWith(MPRIS_PREFIX))
        .map((name) => name.slice(MPRIS_PREFIX.length))
        .filter((id) => id && id !== 'playerctld');
      return { ok: true, ids: [...new Set(ids)], via: 'dbus' };
    }
    return { ok: false, ids: [], error: stderr || res.error?.message || 'playerctl unavailable' };
  }

  async function readPlayer(playerId) {
    const busName = `${MPRIS_PREFIX}${playerId}`;

    let identity = identityCache.get(playerId) || '';
    if (!identity) {
      const idRes = await gdbusCall({
        runner,
        bus: 'session',
        dest: busName,
        objectPath: MPRIS_PATH,
        method: 'org.freedesktop.DBus.Properties.Get',
        args: [MPRIS_ROOT_IFACE, 'Identity']
      });
      if (idRes.ok && typeof idRes.value === 'string') {
        identity = idRes.value;
        identityCache.set(playerId, identity);
      }
    }

    const propsRes = await gdbusCall({
      runner,
      bus: 'session',
      dest: busName,
      objectPath: MPRIS_PATH,
      method: 'org.freedesktop.DBus.Properties.GetAll',
      args: [MPRIS_PLAYER_IFACE]
    });

    if (propsRes.ok && propsRes.value && typeof propsRes.value === 'object') {
      return normalizeMprisPlayer(playerId, propsRes.value, identity);
    }

    // Fallback to playerctl CLI if gdbus query failed
    const [statusRes, metaRes] = await Promise.all([
      runner.exec('playerctl', ['-p', playerId, 'status'], { mutating: false }),
      runner.exec('playerctl', ['-p', playerId, 'metadata'], { mutating: false })
    ]);
    if (!statusRes.ok) {
      return null;
    }
    const meta = metaRes.ok ? parsePlayerctlMetadataOutput(metaRes.stdout) : {};
    return normalizeMprisPlayer(
      playerId,
      {
        PlaybackStatus: statusRes.stdout.trim(),
        Metadata: meta,
        CanControl: true,
        CanPause: true,
        CanPlay: true
      },
      identity
    );
  }

  async function refreshPlayers() {
    if (activeRefreshPromise) {
      pendingRefresh = true;
      return activeRefreshPromise;
    }
    activeRefreshPromise = (async () => {
      try {
        const listed = await listPlayerIds();
        if (!listed.ok) {
          emitter.emit('degraded', { reason: listed.error });
          return [...playersMap.values()];
        }

        const activeIds = new Set(listed.ids);
        for (const cachedId of identityCache.keys()) {
          if (!activeIds.has(cachedId)) {
            identityCache.delete(cachedId);
          }
        }

        const entries = await Promise.all(listed.ids.map((id) => readPlayer(id)));
        const nextMap = new Map();
        for (const item of entries) {
          if (item) {
            nextMap.set(item.id, item);
          }
        }

        const changed = hasPlayersChanged(playersMap, nextMap);
        playersMap = nextMap;
        const list = [...playersMap.values()];
        if (changed) {
          emitter.emit('players', list);
        }
        return list;
      } catch (err) {
        logger?.error('MPRIS refresh failed', { error: err.message });
        emitter.emit('error', err);
        return [...playersMap.values()];
      } finally {
        activeRefreshPromise = null;
        if (pendingRefresh) {
          pendingRefresh = false;
          setImmediate(() => {
            refreshPlayers().catch(() => {});
          });
        }
      }
    })();
    return activeRefreshPromise;
  }

  function hasPlayersChanged(prevMap, nextMap) {
    if (prevMap.size !== nextMap.size) return true;
    for (const [id, nextVal] of nextMap.entries()) {
      const prevVal = prevMap.get(id);
      if (!prevVal) return true;
      if (
        prevVal.status !== nextVal.status ||
        prevVal.title !== nextVal.title ||
        prevVal.artist !== nextVal.artist ||
        prevVal.canControl !== nextVal.canControl ||
        prevVal.canPause !== nextVal.canPause
      ) {
        return true;
      }
    }
    return false;
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshPlayers().catch(() => {});
    }, 50);
  }

  function startFollowProcess() {
    if (followChild) return;
    followChild = runner.spawnLongRunning(
      'playerctl',
      ['-a', '-F', 'metadata', '--format', '{{playerInstance}}|{{lc(status)}}|{{xesam:title}}'],
      { mutating: false }
    );

    if (followChild.stdout) {
      followChild.stdout.setEncoding('utf8');
      followChild.stdout.on('data', () => {
        scheduleRefresh();
      });
    }

    if (followChild.stderr) {
      followChild.stderr.setEncoding('utf8');
      followChild.stderr.on('data', (chunk) => {
        const msg = chunk.trim();
        if (msg && !/no players found/i.test(msg)) {
          logger?.debug('playerctl follow stderr', { msg });
        }
      });
    }

    followChild.on('error', (err) => {
      logger?.warn('playerctl follow failed to start', { error: err.message });
      emitter.emit('degraded', { reason: `playerctl error: ${err.message}` });
    });

    followChild.on('exit', (code, signal) => {
      followChild = null;
      if (started) {
        logger?.warn('playerctl follow exited; restarting in 2s', { code, signal });
        setTimeout(() => {
          if (started) startFollowProcess();
        }, 2000);
      }
    });
  }

  function startDbusNameMonitor() {
    if (dbusMonitorChild) return;
    dbusMonitorChild = runner.spawnLongRunning(
      'dbus-monitor',
      [
        '--session',
        "type='signal',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0namespace='org.mpris.MediaPlayer2'",
        "type='signal',path='/org/mpris/MediaPlayer2',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'"
      ],
      { mutating: false }
    );

    if (dbusMonitorChild.stdout) {
      dbusMonitorChild.stdout.setEncoding('utf8');
      dbusMonitorChild.stdout.on('data', (chunk) => {
        if (chunk.includes('NameOwnerChanged') || chunk.includes('PropertiesChanged')) {
          scheduleRefresh();
        }
      });
    }

    dbusMonitorChild.on('error', (err) => {
      logger?.debug('dbus-monitor unavailable (optional)', { error: err.message });
    });

    dbusMonitorChild.on('exit', () => {
      dbusMonitorChild = null;
    });
  }

  /**
   * Stop or pause one tracked MPRIS player by full bus instance name.
   * Checks `CanControl` and `CanPause`, prefers `Stop`, falls back to `Pause`.
   * @param {string} playerId
   */
  async function stopOrPausePlayer(playerId) {
    const info = await readPlayer(playerId);
    if (!info) {
      return { playerId, ok: true, action: 'already-gone' };
    }
    if (!info.canControl) {
      return {
        playerId,
        ok: false,
        action: 'none',
        reason: `${info.name} reports CanControl=false`
      };
    }

    const stopRes = await runner.exec('playerctl', ['-p', playerId, 'stop'], {
      mutating: true
    });
    if (stopRes.blocked) {
      return { playerId, ok: true, dryRun: true, action: 'stop' };
    }

    if (stopRes.ok) {
      const afterStop = await readPlayer(playerId);
      if (!afterStop || afterStop.status !== 'Playing') {
        return { playerId, ok: true, action: 'stop' };
      }
    }

    if (!info.canPause) {
      return {
        playerId,
        ok: false,
        action: 'stop-failed',
        reason: `${info.name} ignored Stop and reports CanPause=false`
      };
    }

    const pauseRes = await runner.exec('playerctl', ['-p', playerId, 'pause'], {
      mutating: true
    });
    if (pauseRes.blocked) {
      return { playerId, ok: true, dryRun: true, action: 'pause' };
    }

    const afterPause = await readPlayer(playerId);
    if (pauseRes.ok && (!afterPause || afterPause.status !== 'Playing')) {
      return { playerId, ok: true, action: 'pause' };
    }

    return {
      playerId,
      ok: false,
      action: 'failed',
      reason: pauseRes.stderr || `Failed to stop or pause ${info.name}`
    };
  }

  async function start() {
    if (started) {
      return refreshPlayers();
    }
    started = true;
    startFollowProcess();
    startDbusNameMonitor();
    const list = await refreshPlayers();
    emitter.emit('players', list);
    return list;
  }

  function stop() {
    started = false;
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    for (const child of [followChild, dbusMonitorChild]) {
      if (child) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore
        }
      }
    }
    followChild = null;
    dbusMonitorChild = null;
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop,
    refreshPlayers,
    readPlayer,
    stopOrPausePlayer,
    getPlayers: () => [...playersMap.values()]
  };
}

module.exports = {
  parsePlayerList,
  parsePlayerctlMetadataOutput,
  normalizeMprisPlayer,
  createMprisAdapter
};
