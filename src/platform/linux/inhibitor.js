'use strict';

/**
 * Parse `systemd-inhibit --list` lines into structured entries.
 * Columns: WHO UID USER PID COMM WHAT WHY MODE
 * @param {string} stdout
 */
function parseInhibitorList(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    if (line.startsWith('WHO') || /^\d+\s+inhibitors?\s+listed/i.test(line)) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 7) continue;
    const pidIdx = parts.findIndex((p, idx) => idx >= 2 && /^\d+$/.test(p) && /^\d+$/.test(parts[idx - 2]));
    if (pidIdx === -1) continue;
    items.push({
      who: parts.slice(0, pidIdx - 2).join(' '),
      uid: Number(parts[pidIdx - 2]),
      user: parts[pidIdx - 1],
      pid: Number(parts[pidIdx]),
      comm: parts[pidIdx + 1] || '',
      mode: parts[parts.length - 1]
    });
  }
  return items;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sleep inhibitor adapter using a child `systemd-inhibit` process.
 * Verifies by read-back in `systemd-inhibit --list` before reporting held.
 *
 * @param {{ runner: { exec: Function, spawnLongRunning: Function }, logger?: any }} options
 */
function createInhibitorAdapter({ runner, logger }) {
  let child = null;
  let heldPid = null;
  let failsafeTimer = null;

  async function isPidInhibiting(pid) {
    if (!pid) return false;
    const res = await runner.exec('systemd-inhibit', ['--list'], { mutating: false });
    if (!res.ok) return false;
    const entries = parseInhibitorList(res.stdout);
    return entries.some((entry) => entry.pid === pid && entry.mode === 'block');
  }

  /**
   * Acquire a `systemd-inhibit` block lock and confirm via `--list` read-back.
   * @param {{ what?: string, why?: string, failsafeMs?: number }} [opts]
   */
  async function acquire(opts = {}) {
    if (child && !child.killed) {
      const stillHeld = child.blocked ? true : await isPidInhibiting(child.pid);
      if (stillHeld) {
        return { ok: true, dryRun: Boolean(child.blocked), verified: !child.blocked, pid: child.pid };
      }
      await release();
    }

    const what = opts.what || 'sleep';
    const why = opts.why || 'Closed Chord Listening Mode active';
    const args = [
      `--what=${what}`,
      '--mode=block',
      '--who=closed-chord',
      `--why=${why}`,
      'sleep',
      'infinity'
    ];

    child = runner.spawnLongRunning('systemd-inhibit', args, { mutating: true });
    if (child.blocked) {
      return { ok: true, dryRun: true, verified: false, pid: null };
    }

    heldPid = child.pid;
    child.on('exit', (code, signal) => {
      logger?.info('Inhibitor process exited', { pid: heldPid, code, signal });
      if (child && child.pid === heldPid) {
        child = null;
        heldPid = null;
      }
    });

    if (opts.failsafeMs && opts.failsafeMs > 0) {
      failsafeTimer = setTimeout(() => {
        logger?.warn('Inhibitor failsafe timer expired; releasing inhibitor');
        release().catch(() => {});
      }, opts.failsafeMs);
      if (typeof failsafeTimer.unref === 'function') failsafeTimer.unref();
    }

    // Read-back verification (allow up to 1.5s for child registration in logind)
    let verified = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await sleep(150);
      if (!child || child.exitCode !== null) {
        break;
      }
      if (await isPidInhibiting(child.pid)) {
        verified = true;
        break;
      }
    }

    if (!verified) {
      await release();
      return {
        ok: false,
        dryRun: false,
        verified: false,
        pid: null,
        error: 'systemd-inhibit read-back failed to confirm active block inhibitor'
      };
    }

    return { ok: true, dryRun: false, verified: true, pid: heldPid };
  }

  async function release() {
    if (failsafeTimer) {
      clearTimeout(failsafeTimer);
      failsafeTimer = null;
    }
    if (!child) {
      heldPid = null;
      return { ok: true, alreadyReleased: true };
    }
    const target = child;
    const pid = heldPid;
    child = null;
    heldPid = null;

    if (target.blocked) {
      target.kill();
      return { ok: true, dryRun: true };
    }

    try {
      target.kill('SIGTERM');
    } catch {
      return { ok: true };
    }

    for (let i = 0; i < 10; i += 1) {
      if (target.exitCode !== null || target.killed) break;
      await sleep(50);
    }

    if (target.exitCode === null && pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore ESRCH
      }
    }
    return { ok: true, dryRun: false };
  }

  return {
    acquire,
    release,
    isPidInhibiting,
    isActive: () => Boolean(child && !child.killed),
    getPid: () => heldPid
  };
}

module.exports = {
  parseInhibitorList,
  createInhibitorAdapter
};

