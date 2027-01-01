/**
 * Secret redaction & safe logging utilities.
 * Ensures provider API keys, master passwords, and auth headers never appear
 * in logs, error payloads, HTTP responses, or exported story files.
 */

const REDACTED = '[REDACTED]';

const SECRET_KEY_NAMES = new Set([
  'apikey',
  'api_key',
  'x-api-key',
  'x-goog-api-key',
  'authorization',
  'password',
  'masterpassword',
  'secret',
  'clientsecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'privatekey',
  'encryptedkey',
  'derivedkey',
  'dek',
  'kek',
  'rawkey',
  'keyvalue',
  'mastersecret',
  'passphrase',
  'currentsecret',
  'newsecret',
  'wrappeddek',
  'ciphertext',
  'authtag',
  'tag',
  'nonce',
  'salt',
  'kdfparams',
  'manifestmac',
  'vaultkey',
  'recordkey',
  'manifestkey'
]);

const SECRET_PATTERNS = [
  // Groq API keys
  /\bgsk_[A-Za-z0-9_-]{8,}\b/g,
  // Google API keys (Gemini)
  /\bAIza[A-Za-z0-9_-]{12,}\b/g,
  // OpenAI-style / generic sk- keys
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  // Bearer authorization headers / values
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  // Query string or inline key assignments
  /([?&](?:key|api_key|apiKey|token)=)[^&\s"'`]+/gi,
  // Header-like inline representations
  /((?:x-goog-api-key|x-api-key|authorization)\s*[:=]\s*["']?)[^\s"',}]+/gi
];

const registeredSecrets = new Map();

/**
 * Register a known secret string so it is always scrubbed from outputs (ref-counted).
 * Only intended for short-lived server-side protection (never persisted).
 * @param {string} secret
 */
export function registerSecret(secret) {
  if (typeof secret === 'string' && secret.trim().length >= 8) {
    const key = secret.trim();
    registeredSecrets.set(key, (registeredSecrets.get(key) || 0) + 1);
  }
}

/**
 * Decrement reference count for a registered secret and remove when zero.
 * @param {string} secret
 */
export function unregisterSecret(secret) {
  if (typeof secret === 'string') {
    const key = secret.trim();
    const count = registeredSecrets.get(key) || 0;
    if (count <= 1) registeredSecrets.delete(key);
    else registeredSecrets.set(key, count - 1);
  }
}

/**
 * Clear all registered secrets (called on vault lock/shutdown).
 */
export function clearRegisteredSecrets() {
  registeredSecrets.clear();
}

/**
 * Produce a safe display mask for an API key showing only the suffix.
 * Example: "gsk_1234567890abcdef" -> "****...cdef"
 * @param {string} rawKey
 * @returns {string}
 */
export function maskKey(rawKey) {
  if (typeof rawKey !== 'string') return '****';
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) return '****';
  return `****...${trimmed.slice(-4)}`;
}

/**
 * Scrub secrets from a string using both registered exact values and regex patterns.
 * @param {string} input
 * @returns {string}
 */
export function redactString(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  let output = input;

  for (const secret of registeredSecrets.keys()) {
    if (output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    output = output.replace(pattern, (match, prefix) => {
      if (typeof prefix === 'string' && prefix.length > 0 && prefix !== match) {
        return `${prefix}${REDACTED}`;
      }
      return REDACTED;
    });
  }

  return output;
}

function isSensitiveKeyName(key) {
  if (typeof key !== 'string') return false;
  const normalized = key.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (SECRET_KEY_NAMES.has(normalized)) return true;
  const compact = normalized.replace(/[-_]/g, '');
  return SECRET_KEY_NAMES.has(compact);
}

/**
 * Recursively redact secrets from arbitrary values, handling circular references and Error objects.
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
export function redactValue(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message || ''),
      code: value.code ? redactString(String(value.code)) : undefined
    };
  }

  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[Binary ${value.byteLength} bytes]`;
  }

  if (Array.isArray(value)) {
    try {
      return value.map((item) => redactValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }

  const clean = {};
  try {
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKeyName(k)) {
        clean[k] = REDACTED;
      } else {
        clean[k] = redactValue(v, seen);
      }
    }
  } finally {
    seen.delete(value);
  }
  return clean;
}

/**
 * Create a structured, redacting logger.
 * @param {{ scope?: string, writer?: (line: string) => void }} [options]
 */
export function createLogger(options = {}) {
  const scope = options.scope || 'app';
  const writer = options.writer || ((line) => process.stdout.write(`${line}\n`));

  function emit(level, message, meta) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      scope,
      message: redactString(String(message))
    };
    if (meta !== undefined) {
      entry.meta = redactValue(meta);
    }
    writer(JSON.stringify(entry));
  }

  return {
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta)
  };
}
