import crypto from 'node:crypto';

/**
 * Deterministic canonical JSON serialization & SHA-256 helper.
 * Used for vault AAD, vault manifests, canon snapshots, and stable candidate IDs.
 *
 * Rules:
 * - Object keys sorted strictly by UTF-16 code-unit order.
 * - Arrays preserve exact declared order.
 * - Finite numbers only (rejects NaN / Infinity).
 * - Undefined object properties are omitted; explicit null is preserved.
 */

function normalizeCanonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON does not permit non-finite numbers.');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeCanonical(item)));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (value[key] === undefined) continue;
      out[key] = normalizeCanonical(value[key]);
    }
    return out;
  }
  throw new TypeError(`Unsupported value type "${typeof value}" in canonical JSON.`);
}

export function canonicalizeJson(value) {
  return JSON.stringify(normalizeCanonical(value));
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function canonicalSha256(value) {
  return sha256Hex(canonicalizeJson(value));
}
