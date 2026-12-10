'use strict';

const {
  GSETTINGS_POWER_SCHEMA,
  LID_CLOSE_KEY_PREFIX
} = require('../../core/defaults');

/**
 * Parse `gsettings list-recursively <schema>` stdout into a key -> raw GVariant map.
 * @param {string} stdout
 * @param {string} [expectedSchema]
 * @returns {Record<string, string>}
 */
function parseListRecursively(stdout, expectedSchema = GSETTINGS_POWER_SCHEMA) {
  const result = {};
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, schema, key, value] = match;
    if (expectedSchema && schema !== expectedSchema) continue;
    result[key] = value.trim();
  }
  return result;
}

/**
 * Parse `gsettings range <schema> <key>` stdout.
 * Example: "enum\n'blank'\n'suspend'\n..." or "type b\n"
 * @param {string} stdout
 * @returns {{ kind: string, values: string[] }}
 */
function parseRangeOutput(stdout) {
  const lines = String(stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { kind: 'unknown', values: [] };
  }
  if (lines[0] === 'enum') {
    return { kind: 'enum', values: lines.slice(1) };
  }
  return { kind: lines[0], values: lines.slice(1) };
}

/**
 * Ensure a string value is formatted as a serialized GVariant literal when needed.
 * @param {string} value
 * @returns {string}
 */
function toGVariantStringLiteral(value) {
  const trimmed = String(value).trim();
  if (trimmed === 'true' || trimmed === 'false' || /^-?\d+$/.test(trimmed)) {
    return trimmed;
  }
  if (/^'.*'$/.test(trimmed) || /^\[.*\]$/.test(trimmed)) {
    return trimmed;
  }
  return `'${trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * Create the GSettings adapter for reading and restoring Cinnamon power keys.
 * @param {{ runner: { exec: Function }, schema?: string }} options
 */
function createGSettingsAdapter({ runner, schema = GSETTINGS_POWER_SCHEMA }) {
  async function listAll() {
    const res = await runner.exec('gsettings', ['list-recursively', schema], {
      mutating: false
    });
    if (!res.ok) {
      throw new Error(`Failed to read gsettings schema ${schema}: ${res.stderr || res.error?.message || res.exitCode}`);
    }
    return parseListRecursively(res.stdout, schema);
  }

  async function listLidCloseKeys() {
    const all = await listAll();
    const lidKeys = {};
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith(LID_CLOSE_KEY_PREFIX)) {
        lidKeys[key] = value;
      }
    }
    return lidKeys;
  }

  async function getKey(key) {
    const res = await runner.exec('gsettings', ['get', schema, key], {
      mutating: false
    });
    if (!res.ok) {
      throw new Error(`Failed to read gsettings key ${schema} ${key}: ${res.stderr || res.error?.message || res.exitCode}`);
    }
    return res.stdout.trim();
  }

  async function getRange(key) {
    const res = await runner.exec('gsettings', ['range', schema, key], {
      mutating: false
    });
    if (!res.ok) {
      throw new Error(`Failed to read gsettings range ${schema} ${key}: ${res.stderr || res.error?.message || res.exitCode}`);
    }
    return parseRangeOutput(res.stdout);
  }

  async function setKey(key, rawValue) {
    const gvariantValue = toGVariantStringLiteral(rawValue);
    const res = await runner.exec('gsettings', ['set', schema, key, gvariantValue], {
      mutating: true
    });
    if (!res.ok) {
      throw new Error(`Failed to set gsettings ${schema} ${key}=${gvariantValue}: ${res.stderr || res.error?.message || res.exitCode}`);
    }
    return { ...res, value: gvariantValue };
  }

  async function setAndVerifyKey(key, rawValue) {
    const expected = toGVariantStringLiteral(rawValue);
    const setRes = await setKey(key, expected);
    if (setRes.blocked) {
      return { ok: true, dryRun: true, verified: false, expected, actual: null };
    }
    const actual = await getKey(key);
    const verified = actual === expected;
    return { ok: verified, dryRun: false, verified, expected, actual };
  }

  return {
    schema,
    listAll,
    listLidCloseKeys,
    getKey,
    getRange,
    setKey,
    setAndVerifyKey
  };
}

module.exports = {
  parseListRecursively,
  parseRangeOutput,
  toGVariantStringLiteral,
  createGSettingsAdapter
};

