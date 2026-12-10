'use strict';

const { execFile, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

/**
 * Create the single command gateway enforcing execFile argument arrays,
 * timeouts, debug command logging, and fail-closed dry-run blocking.
 *
 * @param {{
 *   dryRun?: boolean,
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   execFileImpl?: Function,
 *   spawnImpl?: Function,
 *   defaultTimeoutMs?: number
 * }} [options]
 */
function createCommandRunner(options = {}) {
  let dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : true;
  const logger = options.logger || {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
  const execFileImpl = options.execFileImpl || execFile;
  const spawnImpl = options.spawnImpl || spawn;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 5000;
  const blockedLog = [];

  function validateCommand(cmd, args) {
    if (typeof cmd !== 'string' || !cmd.trim() || /\s/.test(cmd)) {
      throw new TypeError(`Invalid command executable: ${String(cmd)}`);
    }
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
      throw new TypeError('Command arguments must be an array of strings');
    }
  }

  function formatCommand(cmd, args) {
    return [cmd, ...args].join(' ');
  }

  /**
   * Execute a command once with a timeout.
   * `mutating` defaults to `true` (fail-closed) so read-only calls must opt in
   * with `{ mutating: false }`.
   *
   * @param {string} cmd
   * @param {string[]} [args=[]]
   * @param {{ mutating?: boolean, timeoutMs?: number, env?: NodeJS.ProcessEnv }} [opts]
   * @returns {Promise<{ ok: boolean, dryRun: boolean, blocked: boolean, exitCode: number|null, signal: string|null, stdout: string, stderr: string, error?: Error }>}
   */
  function exec(cmd, args = [], opts = {}) {
    validateCommand(cmd, args);
    const mutating = opts.mutating !== false;
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;

    if (dryRun && mutating) {
      const summary = formatCommand(cmd, args);
      logger.info(`[DRY-RUN] Blocked mutating command: ${summary}`);
      blockedLog.push({ type: 'exec', cmd, args: [...args], timestamp: Date.now() });
      return Promise.resolve({
        ok: true,
        dryRun: true,
        blocked: true,
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: ''
      });
    }

    const startedAt = Date.now();
    return new Promise((resolve) => {
      execFileImpl(
        cmd,
        args,
        {
          shell: false,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          env: opts.env || process.env
        },
        (err, stdout = '', stderr = '') => {
          const durationMs = Date.now() - startedAt;
          const exitCode = err ? (typeof err.code === 'number' ? err.code : null) : 0;
          const signal = err && err.signal ? err.signal : null;
          const ok = !err;

          logger.debug(`exec(${cmd})`, {
            args,
            mutating,
            ok,
            exitCode,
            signal,
            durationMs,
            stdoutPreview: String(stdout).slice(0, 240),
            stderrPreview: String(stderr).slice(0, 240)
          });

          resolve({
            ok,
            dryRun,
            blocked: false,
            exitCode,
            signal,
            stdout: String(stdout),
            stderr: String(stderr),
            error: err || undefined
          });
        }
      );
    });
  }

  /**
   * Spawn a long-running child process (e.g. `gdbus monitor`, `playerctl -F`,
   * or `systemd-inhibit`). Mutating processes are blocked in dry-run mode and
   * return a harmless mock handle.
   *
   * @param {string} cmd
   * @param {string[]} [args=[]]
   * @param {{ mutating?: boolean, env?: NodeJS.ProcessEnv }} [opts]
   */
  function spawnLongRunning(cmd, args = [], opts = {}) {
    validateCommand(cmd, args);
    const mutating = opts.mutating !== false;

    if (dryRun && mutating) {
      const summary = formatCommand(cmd, args);
      logger.info(`[DRY-RUN] Blocked mutating spawn: ${summary}`);
      blockedLog.push({ type: 'spawn', cmd, args: [...args], timestamp: Date.now() });
      const fake = new EventEmitter();
      fake.pid = null;
      fake.dryRun = true;
      fake.blocked = true;
      fake.killed = false;
      fake.kill = () => {
        fake.killed = true;
        fake.emit('exit', 0, null);
        return true;
      };
      return fake;
    }

    logger.debug(`spawn(${cmd})`, { args, mutating });
    const child = spawnImpl(cmd, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: opts.env || process.env
    });
    return child;
  }

  return {
    exec,
    spawnLongRunning,
    isDryRun: () => dryRun,
    setDryRun: (next) => {
      dryRun = Boolean(next);
      logger.info(`Command runner dryRun=${dryRun}`);
    },
    getBlockedHistory: () => [...blockedLog],
    clearBlockedHistory: () => {
      blockedLog.length = 0;
    }
  };
}

module.exports = {
  createCommandRunner
};

