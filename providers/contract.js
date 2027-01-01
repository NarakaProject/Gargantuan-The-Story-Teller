/**
 * Shared provider engine contracts, streaming byte guards, output parser, and error normalization.
 * Zero runtime dependencies.
 */

export const MAX_RESPONSE_BYTES = 256 * 1024; // 256 KiB decompressed response cap
export const MAX_PROMPT_BYTES = 24 * 1024; // 24 KiB untrusted context budget
export const PER_ATTEMPT_TIMEOUT_MS = 45_000;
export const TOTAL_DEADLINE_MS = 75_000;
export const MAX_ATTEMPTS = 2; // 1 initial + at most 1 retry on transient failures
export const MAX_RETRY_AFTER_MS = 10_000;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/;

export function makeProviderError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function isValidModelId(modelId) {
  return typeof modelId === 'string' && MODEL_ID_RE.test(modelId) && !modelId.includes('..') && !modelId.includes('?') && !modelId.includes('#');
}

export function hasForbiddenKeysDeep(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeysDeep(item, seen));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeysDeep(value[key], seen)) return true;
  }
  return false;
}

/**
 * Stream a fetch Response body strictly capped by decompressed UTF-8 byte count.
 * Never trusts Content-Length alone. Cancels reader cleanly on overflow or abort.
 */
export async function readBoundedUtf8Stream(response, maxBytes = MAX_RESPONSE_BYTES, signal = null) {
  const declaredLen = response.headers?.get?.('content-length');
  if (declaredLen !== null && declaredLen !== undefined) {
    const parsed = Number.parseInt(String(declaredLen), 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider response exceeds maximum allowed size.');
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider response exceeds maximum allowed size.');
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider request was cancelled.');
      }
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider response exceeds maximum allowed size.');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }

  const combined = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(combined);
  } catch {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider response is not valid UTF-8.');
  }
}

/**
 * Normalize upstream HTTP status into a safe machine-readable error without leaking raw bodies.
 */
export function normalizeHttpError(status, providerId, retryAfterHeader = null) {
  let retryAfterMs = null;
  if (typeof retryAfterHeader === 'string' && /^\d+$/.test(retryAfterHeader.trim())) {
    retryAfterMs = Math.min(MAX_RETRY_AFTER_MS, Number.parseInt(retryAfterHeader.trim(), 10) * 1000);
  }

  if (status === 401 || status === 403) {
    return makeProviderError(401, 'INVALID_CREDENTIAL', `Provider "${providerId}" rejected the API credential.`, { retryable: false });
  }
  if (status === 404) {
    return makeProviderError(400, 'MODEL_UNSUPPORTED', `Requested model was not found on provider "${providerId}".`, { retryable: false });
  }
  if (status === 402 || status === 429) {
    return makeProviderError(429, 'PROVIDER_RATE_LIMITED', `Provider "${providerId}" rate limit or quota reached.`, { retryable: true, retryAfterMs });
  }
  if (status === 502 || status === 503 || status === 504) {
    return makeProviderError(503, 'PROVIDER_UNAVAILABLE', `Provider "${providerId}" is temporarily unavailable (HTTP ${status}).`, { retryable: true });
  }
  if (status >= 300 && status < 400) {
    return makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `Provider "${providerId}" attempted an unexpected redirect.`, { retryable: false });
  }
  return makeProviderError(502, 'PROVIDER_UNAVAILABLE', `Provider "${providerId}" returned HTTP ${status}.`, { retryable: false });
}

/**
 * Parse untrusted model output strictly into a plain JSON object.
 * Allows stripping one outer ```json ... ``` fence as a logged warning fallback.
 */
export function parseStructuredJsonOutput(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider returned empty content.');
  }

  const warnings = [];
  let candidate = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(candidate);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
    warnings.push('Stripped outer markdown code fence from model output.');
  }

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', 'Model output was not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', 'Model output must be a JSON object.');
  }
  if (hasForbiddenKeysDeep(parsed)) {
    throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', 'Model output contained disallowed object keys.');
  }

  const required = ['startingPosition', 'narrativeRelationship', 'initialSituation', 'immediateContext'];
  for (const field of required) {
    if (typeof parsed[field] !== 'string' || parsed[field].trim().length === 0) {
      throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', `Model output is missing required string field "${field}".`);
    }
    if (parsed[field].length > 8000) {
      throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', `Model output field "${field}" exceeds maximum length.`);
    }
  }

  const cleanList = (arr) =>
    Array.isArray(arr) ? arr.filter((s) => typeof s === 'string').map((s) => s.trim()).filter(Boolean).slice(0, 50) : [];

  const output = {
    startingPosition: parsed.startingPosition.trim(),
    narrativeRelationship: parsed.narrativeRelationship.trim(),
    initialSituation: parsed.initialSituation.trim(),
    immediateContext: parsed.immediateContext.trim(),
    relevantKnowledge: {
      knows: cleanList(parsed.relevantKnowledge?.knows),
      doesNotKnow: cleanList(parsed.relevantKnowledge?.doesNotKnow)
    },
    proposedNewEntities: Array.isArray(parsed.proposedNewEntities)
      ? parsed.proposedNewEntities
          .filter((e) => e && typeof e === 'object')
          .slice(0, 20)
          .map((e) => ({
            name: typeof e.name === 'string' ? e.name.trim().slice(0, 120) : '',
            type: typeof e.type === 'string' ? e.type.trim().slice(0, 60) : '',
            reason: typeof e.reason === 'string' ? e.reason.trim().slice(0, 400) : '',
            isCanon: false // Server-enforced: never auto-canon!
          }))
          .filter((e) => e.name)
      : [],
    claims: Array.isArray(parsed.claims)
      ? parsed.claims
          .filter((c) => c && typeof c === 'object' && typeof c.text === 'string' && c.text.trim())
          .slice(0, 30)
          .map((c) => ({
            text: c.text.trim().slice(0, 600),
            citedProvenanceIds: cleanList(c.citedProvenanceIds),
            epistemicStatus: 'inferred' // Server-enforced: never auto-canon!
          }))
      : []
  };

  return { output, warnings };
}
