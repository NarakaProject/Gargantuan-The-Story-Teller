import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { canonicalizeJson } from '../utils/canonical-json.js';

const scryptAsync = promisify(crypto.scrypt);

/**
 * Gargantuan Local Credential Vault Envelope v1.
 *
 * F1 Consistency Rule:
 * - AES-GCM record AAD authenticates IMMUTABLE identity & crypto fields only:
 *   [formatTag, version, id, providerId, purpose, algorithm, keyVersion, createdAt]
 * - Vault manifestMac (HMAC-SHA256 using HKDF-derived manifestKey) authenticates
 *   ALL record metadata (including mutable label, keyMask, updatedAt), record order,
 *   record count, nonce/tag references, and vault envelope metadata.
 * - Result: Label edits update manifestMac atomically without re-encrypting ciphertext,
 *   while tampering with ANY field anywhere fails authentication immediately.
 */

export const VAULT_FORMAT = 'gargantuan-vault';
export const VAULT_VERSION = 1;
export const SUPPORTED_PROVIDERS = Object.freeze(new Set([
  'groq',
  'gemini',
  'openai',
  'openrouter',
  'anthropic',
  'openai_compatible',
  'anthropic_compatible',
  'ollama',
  'local_openai_compatible'
]));
export const KDF_MAXMEM_BYTES = 320 * 1024 * 1024; // 320 MiB hard ceiling
export const KDF_ESTIMATED_LIMIT_BYTES = 300 * 1024 * 1024; // Headroom below maxmem
export const MAX_MASTER_SECRET_BYTES = 1024;
export const MIN_MASTER_SECRET_CHARS = 12;

export const DEFAULT_KDF_PARAMS = Object.freeze({
  algorithm: 'scrypt',
  normalization: 'NFKC',
  N: 131072, // 2^17 (~128 MiB working memory)
  r: 8,
  p: 1,
  keyLength: 32
});

const SALT_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;
const RECORD_ID_RE = /^cred_[a-zA-Z0-9_-]{6,64}$/;
const ALLOWED_TOP_KEYS = new Set(['format', 'version', 'kdf', 'dekWrap', 'records', 'manifestMac', 'createdAt', 'updatedAt']);
const ALLOWED_RECORD_KEYS = new Set(['id', 'providerId', 'purpose', 'label', 'keyMask', 'keyVersion', 'algorithm', 'nonce', 'ciphertext', 'tag', 'createdAt', 'updatedAt']);

function makeVaultError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function decodeStrictBase64(str, expectedLength, label) {
  if (typeof str !== 'string' || str.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(str)) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', `Vault ${label} is not valid base64.`);
  }
  const buf = Buffer.from(str, 'base64');
  if (expectedLength !== null && buf.byteLength !== expectedLength) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', `Vault ${label} has invalid length.`);
  }
  return buf;
}

export function normalizeMasterSecret(raw) {
  if (typeof raw !== 'string') {
    throw makeVaultError(400, 'INVALID_MASTER_SECRET', 'Master secret must be a string.');
  }
  if (raw.includes('\0')) {
    throw makeVaultError(400, 'INVALID_MASTER_SECRET', 'Master secret contains disallowed NUL character.');
  }
  const normalized = raw.normalize('NFKC');
  if (normalized.length < MIN_MASTER_SECRET_CHARS) {
    throw makeVaultError(
      400,
      'WEAK_MASTER_SECRET',
      `Master secret must be at least ${MIN_MASTER_SECRET_CHARS} characters long.`
    );
  }
  const buf = Buffer.from(normalized, 'utf8');
  if (buf.byteLength > MAX_MASTER_SECRET_BYTES) {
    throw makeVaultError(400, 'INVALID_MASTER_SECRET', 'Master secret exceeds maximum allowed length.');
  }
  return buf;
}

export function estimateScryptMemoryBytes(N, r, p) {
  // OpenSSL single-threaded scrypt working memory: V (128*N*r) + B (128*r*p) + XY (256*r)
  return 128 * N * r + 128 * r * p + 256 * r;
}

export function validateKdfParams(kdf) {
  if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf)) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault KDF metadata is missing or malformed.');
  }
  if (kdf.algorithm !== 'scrypt') {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Unsupported vault KDF algorithm.');
  }
  if (kdf.normalization !== 'NFKC') {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Unsupported master secret normalization.');
  }
  if (!isPowerOfTwo(kdf.N) || kdf.N < 16384 || kdf.N > 262144) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault KDF parameter N is out of allowed bounds.');
  }
  if (kdf.r !== 8) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault KDF parameter r is out of allowed bounds.');
  }
  if (!Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 4) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault KDF parameter p is out of allowed bounds.');
  }
  if (kdf.keyLength !== 32) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault KDF keyLength must be 32.');
  }
  const estimated = estimateScryptMemoryBytes(kdf.N, kdf.r, kdf.p);
  if (estimated > KDF_ESTIMATED_LIMIT_BYTES) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault KDF memory requirement exceeds safety limit.');
  }
  const salt = decodeStrictBase64(kdf.salt, SALT_BYTES, 'salt');
  return { salt };
}

export async function deriveKek(secretBuf, kdf) {
  const { salt } = validateKdfParams(kdf);
  const derived = await scryptAsync(secretBuf, salt, kdf.keyLength, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: KDF_MAXMEM_BYTES
  });
  return Buffer.from(derived);
}

export function deriveSubkeys(dek, saltBuf) {
  const recordKey = Buffer.from(
    crypto.hkdfSync('sha256', dek, saltBuf, Buffer.from('gargantuan-vault-v1-records', 'utf8'), 32)
  );
  const manifestKey = Buffer.from(
    crypto.hkdfSync('sha256', dek, saltBuf, Buffer.from('gargantuan-vault-v1-manifest', 'utf8'), 32)
  );
  return { recordKey, manifestKey };
}

export function buildDekWrapAad(dekWrap, kdf) {
  return Buffer.from(
    canonicalizeJson([
      'gargantuan-vault-dek',
      VAULT_VERSION,
      dekWrap.algorithm,
      dekWrap.keyVersion,
      kdf.algorithm,
      kdf.normalization,
      kdf.N,
      kdf.r,
      kdf.p,
      kdf.keyLength,
      kdf.salt
    ]),
    'utf8'
  );
}

export function buildRecordAad(record) {
  // F1: immutable identity/crypto fields only so label edits update manifestMac without breaking GCM
  return Buffer.from(
    canonicalizeJson([
      'gargantuan-vault-record',
      VAULT_VERSION,
      record.id,
      record.providerId,
      record.purpose,
      record.algorithm,
      record.keyVersion,
      record.createdAt
    ]),
    'utf8'
  );
}

export function wrapDek(dek, kek, kdf, keyVersion = 1) {
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const wrapMeta = {
    algorithm: 'aes-256-gcm',
    keyVersion
  };
  const aad = buildDekWrapAad(wrapMeta, kdf);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    algorithm: 'aes-256-gcm',
    keyVersion,
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64')
  };
}

export function unwrapDek(dekWrap, kek, kdf) {
  if (!dekWrap || typeof dekWrap !== 'object' || dekWrap.algorithm !== 'aes-256-gcm') {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Unsupported DEK wrapping algorithm.');
  }
  if (!Number.isInteger(dekWrap.keyVersion) || dekWrap.keyVersion < 1) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Invalid DEK keyVersion.');
  }
  const nonce = decodeStrictBase64(dekWrap.nonce, NONCE_BYTES, 'DEK nonce');
  const ciphertext = decodeStrictBase64(dekWrap.ciphertext, DEK_BYTES, 'DEK ciphertext');
  const tag = decodeStrictBase64(dekWrap.tag, TAG_BYTES, 'DEK tag');
  const aad = buildDekWrapAad(dekWrap, kdf);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', kek, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // Generic error to avoid wrong-secret vs wrap-tamper oracle
    throw makeVaultError(401, 'VAULT_UNLOCK_FAILED', 'Unable to unlock vault. Verify your master secret.');
  }
}

export function encryptCredentialSecret(plaintext, recordKey, recordMeta) {
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const aad = buildRecordAad(recordMeta);
  const cipher = crypto.createCipheriv('aes-256-gcm', recordKey, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64')
  };
}

export function decryptCredentialSecret(record, recordKey) {
  const nonce = decodeStrictBase64(record.nonce, NONCE_BYTES, 'record nonce');
  const ciphertext = decodeStrictBase64(record.ciphertext, null, 'record ciphertext');
  const tag = decodeStrictBase64(record.tag, TAG_BYTES, 'record tag');
  const aad = buildRecordAad(record);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', recordKey, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw makeVaultError(500, 'VAULT_CORRUPTED', `Credential record "${record.id}" failed authentication.`);
  }
}

export function computeManifestMac(envelope, manifestKey) {
  const manifestPayload = canonicalizeJson({
    format: envelope.format,
    version: envelope.version,
    kdf: envelope.kdf,
    keyVersion: envelope.dekWrap.keyVersion,
    orderedRecordIds: envelope.records.map((r) => r.id),
    recordCount: envelope.records.length,
    recordMeta: envelope.records.map((r) => ({
      id: r.id,
      providerId: r.providerId,
      purpose: r.purpose,
      label: r.label,
      keyMask: r.keyMask,
      keyVersion: r.keyVersion,
      algorithm: r.algorithm,
      nonce: r.nonce,
      tag: r.tag,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    })),
    createdAt: envelope.createdAt,
    updatedAt: envelope.updatedAt
  });
  return crypto.createHmac('sha256', manifestKey).update(manifestPayload, 'utf8').digest('base64');
}

export function verifyManifestMac(envelope, manifestKey) {
  if (typeof envelope.manifestMac !== 'string') return false;
  const expected = Buffer.from(computeManifestMac(envelope, manifestKey), 'base64');
  let actual;
  try {
    actual = decodeStrictBase64(envelope.manifestMac, expected.byteLength, 'manifestMac');
  } catch {
    return false;
  }
  return crypto.timingSafeEqual(expected, actual);
}

export function validateEnvelopeShape(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault envelope must be a JSON object.');
  }
  for (const key of Object.keys(envelope)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw makeVaultError(500, 'VAULT_CORRUPTED', `Unexpected vault envelope field "${key}".`);
    }
  }
  if (envelope.format !== VAULT_FORMAT) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Unrecognized vault format.');
  }
  if (envelope.version !== VAULT_VERSION) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', `Unsupported vault version "${envelope.version}".`);
  }
  validateKdfParams(envelope.kdf);
  if (!envelope.dekWrap || typeof envelope.dekWrap !== 'object') {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Missing DEK wrap metadata.');
  }
  if (!Array.isArray(envelope.records)) {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault records must be an array.');
  }
  const seenIds = new Set();
  for (const rec of envelope.records) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      throw makeVaultError(500, 'VAULT_CORRUPTED', 'Malformed credential record.');
    }
    for (const rk of Object.keys(rec)) {
      if (!ALLOWED_RECORD_KEYS.has(rk)) {
        throw makeVaultError(500, 'VAULT_CORRUPTED', `Unexpected credential record field "${rk}".`);
      }
    }
    if (!RECORD_ID_RE.test(rec.id)) {
      throw makeVaultError(500, 'VAULT_CORRUPTED', 'Invalid credential record ID.');
    }
    if (seenIds.has(rec.id)) {
      throw makeVaultError(500, 'VAULT_CORRUPTED', `Duplicate credential record ID "${rec.id}".`);
    }
    seenIds.add(rec.id);
    if (!SUPPORTED_PROVIDERS.has(rec.providerId)) {
      throw makeVaultError(500, 'VAULT_CORRUPTED', `Unsupported provider "${rec.providerId}" in vault.`);
    }
    if (rec.algorithm !== 'aes-256-gcm') {
      throw makeVaultError(500, 'VAULT_CORRUPTED', `Unsupported record cipher "${rec.algorithm}".`);
    }
    if (rec.purpose !== 'provider_api_key') {
      throw makeVaultError(500, 'VAULT_CORRUPTED', `Unsupported credential purpose "${rec.purpose}".`);
    }
    if (!Number.isInteger(rec.keyVersion) || rec.keyVersion < 1) {
      throw makeVaultError(500, 'VAULT_CORRUPTED', 'Invalid credential keyVersion.');
    }
    decodeStrictBase64(rec.nonce, NONCE_BYTES, 'record nonce');
    decodeStrictBase64(rec.ciphertext, null, 'record ciphertext');
    decodeStrictBase64(rec.tag, TAG_BYTES, 'record tag');
  }
  if (typeof envelope.manifestMac !== 'string') {
    throw makeVaultError(500, 'VAULT_CORRUPTED', 'Vault manifest MAC is missing.');
  }
  return true;
}

export function sanitizeRecordMetadata(record) {
  return {
    id: record.id,
    providerId: record.providerId,
    label: record.label,
    purpose: record.purpose,
    keyMask: record.keyMask,
    keyVersion: record.keyVersion,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

export function createSaltBase64() {
  return crypto.randomBytes(SALT_BYTES).toString('base64');
}

export function createDekBuffer() {
  return crypto.randomBytes(DEK_BYTES);
}
