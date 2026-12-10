'use strict';

const { EventEmitter } = require('node:events');

const TYPE_PREFIXES = [
  'boolean',
  'byte',
  'int16',
  'uint16',
  'int32',
  'uint32',
  'int64',
  'uint64',
  'handle',
  'double',
  'string',
  'objectpath',
  'signature'
];

/**
 * Recursive-descent parser for GLib GVariant text printed by `gdbus call`
 * and `gdbus monitor`.
 * @param {string} input
 * @returns {any}
 */
function parseGVariant(input) {
  const src = String(input || '').trim();
  let pos = 0;

  function skipWs() {
    while (pos < src.length && /\s/.test(src[pos])) {
      pos += 1;
    }
  }

  function parseString(quoteChar) {
    pos += 1; // skip opening quote
    let out = '';
    while (pos < src.length) {
      const ch = src[pos];
      if (ch === '\\') {
        pos += 1;
        if (pos < src.length) {
          const esc = src[pos];
          if (esc === 'n') out += '\n';
          else if (esc === 't') out += '\t';
          else if (esc === 'r') out += '\r';
          else out += esc;
          pos += 1;
        }
        continue;
      }
      if (ch === quoteChar) {
        pos += 1;
        return out;
      }
      out += ch;
      pos += 1;
    }
    return out;
  }

  function skipTypeAnnotation() {
    skipWs();
    if (src[pos] === '@') {
      pos += 1;
      while (pos < src.length && !/\s/.test(src[pos])) {
        pos += 1;
      }
      skipWs();
      return;
    }
    for (const prefix of TYPE_PREFIXES) {
      if (src.startsWith(prefix, pos) && /\s/.test(src[pos + prefix.length] || '')) {
        pos += prefix.length;
        skipWs();
        return;
      }
    }
  }

  function parseValue() {
    skipWs();
    skipTypeAnnotation();
    skipWs();
    if (pos >= src.length) {
      return undefined;
    }

    const ch = src[pos];
    if (ch === '<') {
      pos += 1;
      const inner = parseValue();
      skipWs();
      if (src[pos] === '>') pos += 1;
      return inner;
    }

    if (ch === '(') {
      pos += 1;
      const items = [];
      skipWs();
      while (pos < src.length && src[pos] !== ')') {
        items.push(parseValue());
        skipWs();
        if (src[pos] === ',') {
          pos += 1;
          skipWs();
        } else {
          break;
        }
      }
      if (src[pos] === ')') pos += 1;
      return items.length === 1 ? items[0] : items;
    }

    if (ch === '[') {
      pos += 1;
      const arr = [];
      skipWs();
      while (pos < src.length && src[pos] !== ']') {
        arr.push(parseValue());
        skipWs();
        if (src[pos] === ',') {
          pos += 1;
          skipWs();
        } else {
          break;
        }
      }
      if (src[pos] === ']') pos += 1;
      return arr;
    }

    if (ch === '{') {
      pos += 1;
      const obj = {};
      skipWs();
      while (pos < src.length && src[pos] !== '}') {
        const key = parseValue();
        skipWs();
        if (src[pos] === ':') pos += 1;
        const val = parseValue();
        if (key !== undefined) {
          obj[String(key)] = val;
        }
        skipWs();
        if (src[pos] === ',') {
          pos += 1;
          skipWs();
        } else {
          break;
        }
      }
      if (src[pos] === '}') pos += 1;
      return obj;
    }

    if (ch === '\'' || ch === '"') {
      return parseString(ch);
    }

    const rest = src.slice(pos);
    const boolMatch = /^(true|false)\b/.exec(rest);
    if (boolMatch) {
      pos += boolMatch[1].length;
      return boolMatch[1] === 'true';
    }

    const numMatch = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest);
    if (numMatch) {
      pos += numMatch[1].length;
      return Number(numMatch[1]);
    }

    // Fallback bare token up to delimiter
    const tokenMatch = /^([^,}\]>)\s]+)/.exec(rest);
    if (tokenMatch) {
      pos += tokenMatch[1].length;
      return tokenMatch[1];
    }

    pos += 1;
    return undefined;
  }

  return parseValue();
}

/**
 * Parse one output line from `gdbus monitor`.
 * Example:
 *   /org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)
 *
 * @param {string} line
 * @returns {{ objectPath: string, interfaceName: string, signalName: string, argsText: string, args: any } | null}
 */
function parseMonitorLine(line) {
  const trimmed = String(line || '').trim();
  const match = /^(\/\S*):\s+([A-Za-z0-9_.]+)\.([A-Za-z0-9_]+)\s+(\(.*\))$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const [, objectPath, interfaceName, signalName, argsText] = match;
  let args;
  try {
    args = parseGVariant(argsText);
  } catch {
    args = null;
  }
  return {
    objectPath,
    interfaceName,
    signalName,
    argsText,
    args
  };
}

/**
 * Run a read-only `gdbus call` and parse its output.
 *
 * @param {{
 *   runner: { exec: Function },
 *   bus: 'system'|'session',
 *   dest: string,
 *   objectPath: string,
 *   method: string,
 *   args?: string[],
 *   mutating?: boolean,
 *   timeoutMs?: number
 * }} params
 */
async function gdbusCall(params) {
  const {
    runner,
    bus,
    dest,
    objectPath,
    method,
    args = [],
    mutating = false,
    timeoutMs = 4000
  } = params;

  const busFlag = bus === 'system' ? '--system' : '--session';
  const res = await runner.exec(
    'gdbus',
    ['call', busFlag, '--dest', dest, '--object-path', objectPath, '--method', method, ...args],
    { mutating, timeoutMs }
  );
  if (!res.ok) {
    return { ...res, value: null };
  }
  let value = null;
  try {
    value = parseGVariant(res.stdout);
  } catch {
    value = null;
  }
  return { ...res, value };
}

/**
 * Monitor D-Bus signals via `gdbus monitor` (read-only).
 *
 * @param {{
 *   runner: { spawnLongRunning: Function },
 *   bus: 'system'|'session',
 *   dest: string,
 *   objectPath?: string
 * }} params
 */
function createGdbusMonitor(params) {
  const { runner, bus, dest, objectPath } = params;
  const emitter = new EventEmitter();
  let child = null;
  let buffer = '';
  let stopped = false;

  function handleLine(line) {
    const parsed = parseMonitorLine(line);
    if (parsed) {
      emitter.emit('signal', parsed);
    }
  }

  function start() {
    if (child) {
      return;
    }
    stopped = false;
    const args = ['monitor', bus === 'system' ? '--system' : '--session', '--dest', dest];
    if (objectPath) {
      args.push('--object-path', objectPath);
    }
    child = runner.spawnLongRunning('gdbus', args, { mutating: false });

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          handleLine(line);
        }
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        const msg = chunk.trim();
        if (msg) {
          emitter.emit('stderr', msg);
        }
      });
    }

    child.on('error', (err) => {
      emitter.emit('error', err);
    });

    child.on('exit', (code, signal) => {
      child = null;
      if (!stopped) {
        emitter.emit('exit', { code, signal });
      }
    });
  }

  function stop() {
    stopped = true;
    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      child = null;
    }
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    stop
  };
}

module.exports = {
  parseGVariant,
  parseMonitorLine,
  gdbusCall,
  createGdbusMonitor
};

