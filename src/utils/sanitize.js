'use strict';

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Strip ASCII control characters and bidirectional overrides, normalize spaces,
 * and cap length for untrusted strings (e.g. MPRIS song metadata).
 * @param {unknown} value
 * @param {number} [maxLen=160]
 * @returns {string}
 */
function sanitizeText(value, maxLen = 160) {
  if (value === null || value === undefined) {
    return '';
  }
  const cleaned = String(value)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  if (maxLen <= 1) {
    return cleaned.slice(0, maxLen);
  }
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Parse a decimal integer safely, returning fallback on invalid input.
 * @param {unknown} value
 * @param {number|null} [fallback=null]
 * @returns {number|null}
 */
function parseIntSafe(value, fallback = null) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

module.exports = {
  sanitizeText,
  parseIntSafe
};

