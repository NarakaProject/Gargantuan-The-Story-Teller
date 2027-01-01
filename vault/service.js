import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {
  clearRegisteredSecrets,
  maskKey,
  registerSecret,
  unregisterSecret
} from '../security/redactor.js';
import { isPostRenameError, writeJsonAtomic } from '../storage/atomic.js';
import { PathSecurityError, assertNoSymlinkEscape, ensureDir, resolveInside } from '../storage/paths.js';
import {
  DEFAULT_KDF_PARAMS,
  SUPPORTED_PROVIDERS,
  VAULT_FORMAT,
  VAULT_VERSION,
  computeManifestMac,
  createDekBuffer,
  createSaltBase64,
  decryptCredentialSecret,
  deriveKek,
  deriveSubkeys,
  encryptCredentialSecret,
  normalizeMasterSecret,
  sanitizeRecordMetadata,
  unwrapDek,
  validateEnvelopeShape,
  verifyManifestMac,
  wrapDek
} from './envelope.js';

/**
 * Local-first encrypted Credential Vault service (M4).
 *
 * Incorporates:
 * - F1: Immutable record AAD + full-vault HMAC-SHA256 manifestMac (label edits don't break GCM).
 * - F2: Does NOT store activeCredentialId (sole source of truth is data/config/providers.json).
 * - F4: Distinguishes before_rename vs after_rename atomic write uncertainty and verifies disk state.
 * - F6: Active-operation lease counter + single coalesced lockPromise + abort controller so
 *       new credential retrieval is rejected immediately on lock(), active provider calls abort,
 *       and key buffers zero-fill after in-flight leases complete.
 */

const OPEN_READ_FLAGS =
  fs.constants?.O_NOFOLLOW !== undefined
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export class VaultService {
  /**
   * @param {{ vault: string }} layout
   * @param {{
   *   logger?: any,
   *   autoLockMinutes?: number,
   *   kdfOverride?: { N: number, r?: number, p?: number },
   *   now?: () => number,
   *   onCredentialDeleted?: (credentialId: string) => Promise<void> | void
   * }} [options]
   */
  constructor(layout, options = {}) {
    this.vaultDir = layout.vault;
    this.vaultFile = resolveInside(this.vaultDir, 'vault.enc.json');
    this.backupFile = resolveInside(this.vaultDir, 'vault.enc.bak');
    this.logger = options.logger || null;
    this.now = options.now || (() => Date.now());
    this.onCredentialDeleted = options.onCredentialDeleted || null;
    this.kdfOverride = options.kdfOverride || null;

    this.state = 'uninitialized'; // uninitialized | locked | unlocking | unlocked | locking | corrupted
    this.envelope = null;
    this.dek = null;
    this.recordKey = null;
    this.manifestKey = null;
    this.sessionAbortController = null;

    // F6 lock/lease synchronization
    this.inFlightCredentialOps = 0;
    this.inFlightWaiters = [];
    this.lockPromise = null;
    this.opChain = Promise.resolve();

    // Auto-lock & online failed-unlock backoff
    this.autoLockMinutes = this.clampAutoLockMinutes(options.autoLockMinutes ?? 15);
    this.lastActivityAt = null;
    this.idleTimer = null;
    this.failedUnlocks = 0;
    this.backoffUntil = 0;
    this.corruptReason = null;
  }

  clampAutoLockMinutes(value) {
    const n = Number.parseInt(String(value), 10);
    if (!Number.isInteger(n)) return 15;
    return Math.min(60, Math.max(5, n));
  }

  async withVaultMutex(fn) {
    const prev = this.opChain;
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this.opChain = prev.then(() => current);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async safeReadEnvelope(targetPath) {
    await ensureDir(this.vaultDir, 0o700);
    await assertNoSymlinkEscape(this.vaultDir, targetPath);
    let handle;
    try {
      handle = await fs.open(targetPath, OPEN_READ_FLAGS);
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw makeError(500, 'VAULT_CORRUPTED', 'Vault file is not a regular file.');
      }
      const raw = await handle.readFile('utf8');
      if (raw.includes('\0')) {
        throw makeError(500, 'VAULT_CORRUPTED', 'Vault file contains disallowed NUL bytes.');
      }
      const parsed = JSON.parse(raw);
      validateEnvelopeShape(parsed);
      return { found: true, envelope: parsed };
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { found: false, envelope: null };
      }
      if (error && error.code === 'ELOOP') {
        throw new PathSecurityError('Rejected symlinked vault file.');
      }
      if (error && error.code === 'VAULT_CORRUPTED') throw error;
      throw makeError(500, 'VAULT_CORRUPTED', 'Vault file could not be parsed.');
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async init() {
    return this.withVaultMutex(async () => {
      try {
        const res = await this.safeReadEnvelope(this.vaultFile);
        if (!res.found) {
          this.state = 'uninitialized';
          this.envelope = null;
        } else {
          this.state = 'locked';
          this.envelope = res.envelope;
          this.corruptReason = null;
        }
      } catch (error) {
        this.state = 'corrupted';
        this.corruptReason = error.message || 'Vault file is corrupted.';
        this.logger?.error('Vault initialization detected corrupted vault', { code: error.code });
      }
    });
  }

  async hasBackup() {
    try {
      const stat = await fs.lstat(this.backupFile);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
  }

  buildKdfParams() {
    const base = {
      ...DEFAULT_KDF_PARAMS,
      salt: createSaltBase64()
    };
    if (this.kdfOverride) {
      return {
        ...base,
        N: this.kdfOverride.N,
        r: this.kdfOverride.r ?? base.r,
        p: this.kdfOverride.p ?? base.p
      };
    }
    return base;
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  touchActivity() {
    if (this.state !== 'unlocked') return;
    this.lastActivityAt = this.now();
    this.clearIdleTimer();
    const delayMs = this.autoLockMinutes * 60 * 1000;
    this.idleTimer = setTimeout(() => {
      this.lock().catch(() => {});
    }, delayMs);
    this.idleTimer.unref?.();
  }

  zeroAndDropKeys() {
    if (this.dek) {
      this.dek.fill(0);
      this.dek = null;
    }
    if (this.recordKey) {
      this.recordKey.fill(0);
      this.recordKey = null;
    }
    if (this.manifestKey) {
      this.manifestKey.fill(0);
      this.manifestKey = null;
    }
    clearRegisteredSecrets();
  }

  notifyInFlightWaiters() {
    if (this.inFlightCredentialOps === 0 && this.inFlightWaiters.length > 0) {
      const waiters = this.inFlightWaiters.splice(0, this.inFlightWaiters.length);
      for (const resolve of waiters) resolve();
    }
  }

  waitForInFlightCredentialOps(timeoutMs = 5000) {
    if (this.inFlightCredentialOps === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), timeoutMs);
      timer.unref?.();
      this.inFlightWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  requireUnlocked() {
    if (this.state === 'uninitialized') {
      throw makeError(428, 'VAULT_UNINITIALIZED', 'Credential vault has not been initialized yet.');
    }
    if (this.state === 'corrupted') {
      throw makeError(500, 'VAULT_CORRUPTED', this.corruptReason || 'Vault is corrupted.');
    }
    if (this.state !== 'unlocked' || !this.dek || !this.recordKey || !this.manifestKey || !this.envelope) {
      throw makeError(423, 'VAULT_LOCKED', 'Credential vault is locked. Unlock it first.');
    }
  }

  async persistEnvelopeWithBackup(nextEnvelope, { writeBackup = true, afterRenameHook } = {}) {
    await ensureDir(this.vaultDir, 0o700);
    await assertNoSymlinkEscape(this.vaultDir, this.vaultFile);

    if (writeBackup && this.envelope) {
      await assertNoSymlinkEscape(this.vaultDir, this.backupFile);
      await writeJsonAtomic(this.backupFile, this.envelope, { mode: 0o600, strictDirSync: false });
    }

    try {
      await writeJsonAtomic(this.vaultFile, nextEnvelope, {
        mode: 0o600,
        strictDirSync: true,
        afterRenameHook
      });
    } catch (error) {
      // F4: Distinguish pre-rename failure vs uncertain post-rename outcome
      if (isPostRenameError(error)) {
        try {
          const check = await this.safeReadEnvelope(this.vaultFile);
          if (check.found && check.envelope.manifestMac === nextEnvelope.manifestMac) {
            this.envelope = check.envelope;
            throw makeError(
              500,
              'COMMITTED_DURABILITY_UNCERTAIN',
              'Vault update committed to disk, but directory durability sync failed. Verify disk state before retrying.',
              { commitOutcome: 'COMMITTED_DURABILITY_UNCERTAIN' }
            );
          }
        } catch (verifyErr) {
          if (verifyErr.code === 'COMMITTED_DURABILITY_UNCERTAIN') throw verifyErr;
        }
        throw makeError(
          500,
          'RECOVERY_REQUIRED',
          'Vault write entered an uncertain post-rename state. Inspect vault before retrying.',
          { commitOutcome: 'RECOVERY_REQUIRED' }
        );
      }
      throw error;
    }

    this.envelope = nextEnvelope;
  }

  async getStatus() {
    const backupPresent = await this.hasBackup();
    return {
      state: this.state,
      credentialCount: this.envelope ? this.envelope.records.length : 0,
      autoLockMinutes: this.autoLockMinutes,
      hasBackup: backupPresent,
      lastActivityAt: this.state === 'unlocked' && this.lastActivityAt ? new Date(this.lastActivityAt).toISOString() : null,
      corruptReason: this.state === 'corrupted' ? this.corruptReason : null,
      records: this.state === 'unlocked' && this.envelope
        ? this.envelope.records.map(sanitizeRecordMetadata)
        : []
    };
  }

  setAutoLockMinutes(minutes) {
    const n = Number.parseInt(String(minutes), 10);
    if (!Number.isInteger(n) || n < 5 || n > 60) {
      throw makeError(400, 'INVALID_AUTO_LOCK', 'autoLockMinutes must be an integer between 5 and 60.');
    }
    this.autoLockMinutes = n;
    if (this.state === 'unlocked') this.touchActivity();
    return { autoLockMinutes: this.autoLockMinutes };
  }

  async create(masterSecret, options = {}) {
    return this.withVaultMutex(async () => {
      if (this.state !== 'uninitialized') {
        throw makeError(409, 'VAULT_ALREADY_EXISTS', 'Credential vault is already initialized.');
      }
      if (options.autoLockMinutes !== undefined) {
        this.setAutoLockMinutes(options.autoLockMinutes);
      }
      const secretBuf = normalizeMasterSecret(masterSecret);
      const kdf = this.buildKdfParams();
      const saltBuf = Buffer.from(kdf.salt, 'base64');
      let kek;
      let dek;
      try {
        kek = await deriveKek(secretBuf, kdf);
        dek = createDekBuffer();
        const { recordKey, manifestKey } = deriveSubkeys(dek, saltBuf);
        const nowIso = new Date(this.now()).toISOString();
        const env = {
          format: VAULT_FORMAT,
          version: VAULT_VERSION,
          kdf,
          dekWrap: wrapDek(dek, kek, kdf, 1),
          records: [],
          manifestMac: '',
          createdAt: nowIso,
          updatedAt: nowIso
        };
        env.manifestMac = computeManifestMac(env, manifestKey);
        await this.persistEnvelopeWithBackup(env, { writeBackup: false });

        this.dek = dek;
        dek = null;
        this.recordKey = recordKey;
        this.manifestKey = manifestKey;
        this.sessionAbortController = new AbortController();
        this.state = 'unlocked';
        this.failedUnlocks = 0;
        this.backoffUntil = 0;
        this.touchActivity();
        return await this.getStatus();
      } finally {
        secretBuf.fill(0);
        if (kek) kek.fill(0);
        if (dek) dek.fill(0);
      }
    });
  }

  async unlock(masterSecret) {
    if (this.state === 'unlocking' || this.state === 'locking') {
      throw makeError(409, 'VAULT_BUSY', 'Vault state transition already in progress.');
    }
    return this.withVaultMutex(async () => {
      if (this.state === 'uninitialized') {
        throw makeError(428, 'VAULT_UNINITIALIZED', 'Credential vault has not been initialized yet.');
      }
      if (this.state === 'corrupted') {
        throw makeError(500, 'VAULT_CORRUPTED', this.corruptReason || 'Vault is corrupted.');
      }
      if (this.state === 'unlocked') {
        this.touchActivity();
        return await this.getStatus();
      }
      const nowTs = this.now();
      if (nowTs < this.backoffUntil) {
        const retryAfterSec = Math.ceil((this.backoffUntil - nowTs) / 1000);
        throw makeError(429, 'UNLOCK_THROTTLED', `Too many failed unlock attempts. Retry in ${retryAfterSec}s.`, {
          retryAfterSec
        });
      }

      const secretBuf = normalizeMasterSecret(masterSecret);
      this.state = 'unlocking';
      let kek;
      let dek;
      let recordKey;
      let manifestKey;
      try {
        const loaded = await this.safeReadEnvelope(this.vaultFile);
        if (!loaded.found) {
          this.state = 'uninitialized';
          throw makeError(428, 'VAULT_UNINITIALIZED', 'Credential vault has not been initialized yet.');
        }
        const env = loaded.envelope;
        kek = await deriveKek(secretBuf, env.kdf);
        dek = unwrapDek(env.dekWrap, kek, env.kdf);
        const saltBuf = Buffer.from(env.kdf.salt, 'base64');
        const subkeys = deriveSubkeys(dek, saltBuf);
        recordKey = subkeys.recordKey;
        manifestKey = subkeys.manifestKey;

        if (!verifyManifestMac(env, manifestKey)) {
          this.state = 'corrupted';
          this.corruptReason = 'Vault manifest authentication failed. The vault may have been tampered with.';
          throw makeError(500, 'VAULT_CORRUPTED', this.corruptReason);
        }

        this.envelope = env;
        this.dek = dek;
        this.recordKey = recordKey;
        this.manifestKey = manifestKey;
        dek = null;
        recordKey = null;
        manifestKey = null;
        this.sessionAbortController = new AbortController();
        this.state = 'unlocked';
        this.failedUnlocks = 0;
        this.backoffUntil = 0;
        this.touchActivity();
        return await this.getStatus();
      } catch (error) {
        if (error.code === 'VAULT_UNLOCK_FAILED') {
          this.failedUnlocks += 1;
          if (this.failedUnlocks >= 5) {
            const delayMs = Math.min(30000, 2000 * 2 ** (this.failedUnlocks - 5));
            this.backoffUntil = this.now() + delayMs;
          }
          this.state = 'locked';
        } else if (this.state === 'unlocking') {
          this.state = 'locked';
        }
        throw error;
      } finally {
        secretBuf.fill(0);
        if (kek) kek.fill(0);
        if (dek) dek.fill(0);
        if (recordKey) recordKey.fill(0);
        if (manifestKey) manifestKey.fill(0);
      }
    });
  }

  /**
   * F6: Coalesced lock with explicit completion point.
   * Immediately blocks new credential retrieval, aborts active provider requests,
   * awaits in-flight credential leases, then zero-fills derived keys.
   */
  lock() {
    if (this.state === 'uninitialized' || this.state === 'locked' || this.state === 'corrupted') {
      return Promise.resolve({ state: this.state });
    }
    if (this.lockPromise) return this.lockPromise;

    this.state = 'locking';
    this.clearIdleTimer();
    const controller = this.sessionAbortController;
    this.sessionAbortController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error('Vault was locked.'));
    }

    this.lockPromise = (async () => {
      try {
        await this.waitForInFlightCredentialOps(5000);
        await this.withVaultMutex(async () => {
          this.zeroAndDropKeys();
          this.lastActivityAt = null;
          this.state = 'locked';
        });
        return { state: 'locked' };
      } finally {
        this.lockPromise = null;
      }
    })();

    return this.lockPromise;
  }

  /**
   * Acquire an immutable decrypted credential snapshot strictly while unlocked.
   * Prevents concurrent lock() from clearing key buffers mid-decrypt (F6).
   */
  async withCredential(credentialId, consumer) {
    if (this.state !== 'unlocked' || !this.recordKey || !this.envelope || !this.sessionAbortController) {
      this.requireUnlocked();
    }
    const record = this.envelope.records.find((r) => r.id === credentialId);
    if (!record) {
      throw makeError(404, 'CREDENTIAL_NOT_FOUND', `Credential "${credentialId}" was not found in vault.`);
    }

    const sessionSignal = this.sessionAbortController.signal;
    this.inFlightCredentialOps += 1;
    let apiKey = null;
    try {
      apiKey = decryptCredentialSecret(record, this.recordKey);
      registerSecret(apiKey);
      const snapshot = Object.freeze({
        id: record.id,
        providerId: record.providerId,
        label: record.label,
        keyMask: record.keyMask,
        apiKey
      });
      return await consumer(snapshot, sessionSignal);
    } finally {
      if (apiKey) unregisterSecret(apiKey);
      apiKey = null;
      this.inFlightCredentialOps -= 1;
      this.notifyInFlightWaiters();
    }
  }

  listCredentials(providerId = null) {
    this.requireUnlocked();
    const list = this.envelope.records
      .filter((r) => !providerId || r.providerId === providerId)
      .map(sanitizeRecordMetadata);
    return list;
  }

  getCredentialMeta(credentialId) {
    this.requireUnlocked();
    const rec = this.envelope.records.find((r) => r.id === credentialId);
    return rec ? sanitizeRecordMetadata(rec) : null;
  }

  async addCredential({ providerId, label, apiKey }, options = {}) {
    return this.withVaultMutex(async () => {
      this.requireUnlocked();
      if (!SUPPORTED_PROVIDERS.has(providerId)) {
        throw makeError(400, 'PROVIDER_UNSUPPORTED', `Unsupported provider "${providerId}".`);
      }
      const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 80) : '';
      if (!cleanLabel) {
        throw makeError(400, 'INVALID_CREDENTIAL_LABEL', 'Credential label is required.');
      }
      const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
      if (cleanKey.length < 8 || cleanKey.length > 512) {
        throw makeError(400, 'INVALID_API_KEY', 'API key must be between 8 and 512 characters.');
      }

      const nowIso = new Date(this.now()).toISOString();
      const baseMeta = {
        id: `cred_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        providerId,
        purpose: 'provider_api_key',
        label: cleanLabel,
        keyMask: maskKey(cleanKey),
        keyVersion: this.envelope.dekWrap.keyVersion,
        algorithm: 'aes-256-gcm',
        createdAt: nowIso,
        updatedAt: nowIso
      };
      const enc = encryptCredentialSecret(cleanKey, this.recordKey, baseMeta);
      const record = { ...baseMeta, ...enc };

      const nextEnvelope = {
        ...this.envelope,
        records: [...this.envelope.records, record],
        updatedAt: nowIso,
        manifestMac: ''
      };
      nextEnvelope.manifestMac = computeManifestMac(nextEnvelope, this.manifestKey);
      await this.persistEnvelopeWithBackup(nextEnvelope, { afterRenameHook: options.afterRenameHook });
      this.touchActivity();
      return sanitizeRecordMetadata(record);
    });
  }

  /**
   * M4.1: Return SHA-256 fingerprints of existing vault keys strictly in memory
   * while unlocked (never returns plaintext keys!). Used for duplicate detection
   * during batch import preview.
   */
  getExistingKeyFingerprints() {
    this.requireUnlocked();
    const fps = new Set();
    for (const rec of this.envelope.records) {
      const plaintext = decryptCredentialSecret(rec, this.recordKey);
      const fp = crypto.createHash('sha256').update(plaintext.trim(), 'utf8').digest('hex');
      fps.add(fp);
    }
    return fps;
  }

  /**
   * M4.1: Atomically import multiple pre-validated credential entries in a single
   * vault envelope write. Existing M4 credentials remain untouched; duplicates skipped.
   */
  async batchAddCredentials(entries) {
    return this.withVaultMutex(async () => {
      this.requireUnlocked();
      if (!Array.isArray(entries) || entries.length === 0) {
        return { imported: [], skippedDuplicates: [] };
      }

      const existingFps = new Set();
      for (const rec of this.envelope.records) {
        const pt = decryptCredentialSecret(rec, this.recordKey);
        existingFps.add(crypto.createHash('sha256').update(pt.trim(), 'utf8').digest('hex'));
      }

      const nowIso = new Date(this.now()).toISOString();
      const addedRecords = [];
      const skippedDuplicates = [];

      for (const entry of entries) {
        if (!entry || !SUPPORTED_PROVIDERS.has(entry.providerId)) continue;
        const cleanLabel = typeof entry.label === 'string' ? entry.label.trim().slice(0, 80) : '';
        const cleanKey = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
        if (!cleanLabel || cleanKey.length < 8 || cleanKey.length > 512) continue;

        const fp = crypto.createHash('sha256').update(cleanKey, 'utf8').digest('hex');
        if (existingFps.has(fp)) {
          skippedDuplicates.push({ line: entry.line ?? null, providerId: entry.providerId, label: cleanLabel, keyMask: maskKey(cleanKey) });
          continue;
        }
        existingFps.add(fp);

        const baseMeta = {
          id: `cred_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
          providerId: entry.providerId,
          purpose: 'provider_api_key',
          label: cleanLabel,
          keyMask: maskKey(cleanKey),
          keyVersion: this.envelope.dekWrap.keyVersion,
          algorithm: 'aes-256-gcm',
          createdAt: nowIso,
          updatedAt: nowIso
        };
        const enc = encryptCredentialSecret(cleanKey, this.recordKey, baseMeta);
        addedRecords.push({ ...baseMeta, ...enc });
      }

      if (addedRecords.length > 0) {
        const nextEnvelope = {
          ...this.envelope,
          records: [...this.envelope.records, ...addedRecords],
          updatedAt: nowIso,
          manifestMac: ''
        };
        nextEnvelope.manifestMac = computeManifestMac(nextEnvelope, this.manifestKey);
        await this.persistEnvelopeWithBackup(nextEnvelope);
      }
      this.touchActivity();
      return {
        imported: addedRecords.map(sanitizeRecordMetadata),
        skippedDuplicates
      };
    });
  }

  async updateCredential(credentialId, patch, options = {}) {
    return this.withVaultMutex(async () => {
      this.requireUnlocked();
      const idx = this.envelope.records.findIndex((r) => r.id === credentialId);
      if (idx === -1) {
        throw makeError(404, 'CREDENTIAL_NOT_FOUND', `Credential "${credentialId}" was not found.`);
      }
      const current = this.envelope.records[idx];
      const nowIso = new Date(this.now()).toISOString();
      let updated = { ...current, updatedAt: nowIso };

      if (patch.label !== undefined) {
        const cleanLabel = typeof patch.label === 'string' ? patch.label.trim().slice(0, 80) : '';
        if (!cleanLabel) {
          throw makeError(400, 'INVALID_CREDENTIAL_LABEL', 'Credential label cannot be empty.');
        }
        // F1: Updating label does NOT require re-encryption because label is authenticated by manifestMac
        updated.label = cleanLabel;
      }

      if (patch.apiKey !== undefined) {
        const cleanKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : '';
        if (cleanKey.length < 8 || cleanKey.length > 512) {
          throw makeError(400, 'INVALID_API_KEY', 'API key must be between 8 and 512 characters.');
        }
        const enc = encryptCredentialSecret(cleanKey, this.recordKey, updated);
        updated = {
          ...updated,
          keyMask: maskKey(cleanKey),
          nonce: enc.nonce,
          ciphertext: enc.ciphertext,
          tag: enc.tag
        };
      }

      const nextRecords = [...this.envelope.records];
      nextRecords[idx] = updated;
      const nextEnvelope = {
        ...this.envelope,
        records: nextRecords,
        updatedAt: nowIso,
        manifestMac: ''
      };
      nextEnvelope.manifestMac = computeManifestMac(nextEnvelope, this.manifestKey);
      await this.persistEnvelopeWithBackup(nextEnvelope, { afterRenameHook: options.afterRenameHook });
      this.touchActivity();
      return sanitizeRecordMetadata(updated);
    });
  }

  async deleteCredential(credentialId) {
    return this.withVaultMutex(async () => {
      this.requireUnlocked();
      const exists = this.envelope.records.some((r) => r.id === credentialId);
      if (!exists) {
        throw makeError(404, 'CREDENTIAL_NOT_FOUND', `Credential "${credentialId}" was not found.`);
      }
      const nowIso = new Date(this.now()).toISOString();
      const nextEnvelope = {
        ...this.envelope,
        records: this.envelope.records.filter((r) => r.id !== credentialId),
        updatedAt: nowIso,
        manifestMac: ''
      };
      nextEnvelope.manifestMac = computeManifestMac(nextEnvelope, this.manifestKey);
      await this.persistEnvelopeWithBackup(nextEnvelope);
      if (typeof this.onCredentialDeleted === 'function') {
        await this.onCredentialDeleted(credentialId);
      }
      this.touchActivity();
      return { deleted: true, id: credentialId };
    });
  }

  async changeMasterSecret(currentSecret, newSecret) {
    return this.withVaultMutex(async () => {
      this.requireUnlocked();
      const curBuf = normalizeMasterSecret(currentSecret);
      const newBuf = normalizeMasterSecret(newSecret);
      let curKek;
      let newKek;
      let verifyDek;
      let nextRecordKey;
      let nextManifestKey;
      try {
        // Re-verify current secret against envelope wrap
        curKek = await deriveKek(curBuf, this.envelope.kdf);
        verifyDek = unwrapDek(this.envelope.dekWrap, curKek, this.envelope.kdf);

        const nextKdf = this.buildKdfParams();
        newKek = await deriveKek(newBuf, nextKdf);
        const saltBuf = Buffer.from(nextKdf.salt, 'base64');
        const subkeys = deriveSubkeys(verifyDek, saltBuf);
        nextRecordKey = subkeys.recordKey;
        nextManifestKey = subkeys.manifestKey;

        // Re-encrypt all records under new derived recordKey (bound to new salt)
        const nowIso = new Date(this.now()).toISOString();
        const nextRecords = this.envelope.records.map((rec) => {
          const plaintext = decryptCredentialSecret(rec, this.recordKey);
          const nextRecMeta = { ...rec, updatedAt: nowIso };
          const enc = encryptCredentialSecret(plaintext, nextRecordKey, nextRecMeta);
          return { ...nextRecMeta, ...enc };
        });

        const nextEnvelope = {
          ...this.envelope,
          kdf: nextKdf,
          dekWrap: wrapDek(verifyDek, newKek, nextKdf, this.envelope.dekWrap.keyVersion),
          records: nextRecords,
          updatedAt: nowIso,
          manifestMac: ''
        };
        nextEnvelope.manifestMac = computeManifestMac(nextEnvelope, nextManifestKey);
        await this.persistEnvelopeWithBackup(nextEnvelope);

        this.recordKey?.fill(0);
        this.manifestKey?.fill(0);
        this.recordKey = nextRecordKey;
        this.manifestKey = nextManifestKey;
        nextRecordKey = null;
        nextManifestKey = null;
        this.touchActivity();
        return { changed: true };
      } finally {
        curBuf.fill(0);
        newBuf.fill(0);
        if (curKek) curKek.fill(0);
        if (newKek) newKek.fill(0);
        if (verifyDek) verifyDek.fill(0);
        if (nextRecordKey) nextRecordKey.fill(0);
        if (nextManifestKey) nextManifestKey.fill(0);
      }
    });
  }

  async rotateDek(masterSecret) {
    return this.withVaultMutex(async () => {
      this.requireUnlocked();
      const secretBuf = normalizeMasterSecret(masterSecret);
      let kek;
      let newDek;
      let newRecordKey;
      let newManifestKey;
      try {
        kek = await deriveKek(secretBuf, this.envelope.kdf);
        // Verify master secret before rotating
        const checkDek = unwrapDek(this.envelope.dekWrap, kek, this.envelope.kdf);
        checkDek.fill(0);

        newDek = createDekBuffer();
        const saltBuf = Buffer.from(this.envelope.kdf.salt, 'base64');
        const subkeys = deriveSubkeys(newDek, saltBuf);
        newRecordKey = subkeys.recordKey;
        newManifestKey = subkeys.manifestKey;

        const nextKeyVersion = this.envelope.dekWrap.keyVersion + 1;
        const nowIso = new Date(this.now()).toISOString();
        const nextRecords = this.envelope.records.map((rec) => {
          const plaintext = decryptCredentialSecret(rec, this.recordKey);
          const nextRecMeta = { ...rec, keyVersion: nextKeyVersion, updatedAt: nowIso };
          const enc = encryptCredentialSecret(plaintext, newRecordKey, nextRecMeta);
          return { ...nextRecMeta, ...enc };
        });

        const nextEnvelope = {
          ...this.envelope,
          dekWrap: wrapDek(newDek, kek, this.envelope.kdf, nextKeyVersion),
          records: nextRecords,
          updatedAt: nowIso,
          manifestMac: ''
        };
        nextEnvelope.manifestMac = computeManifestMac(nextEnvelope, newManifestKey);
        await this.persistEnvelopeWithBackup(nextEnvelope);

        this.dek?.fill(0);
        this.recordKey?.fill(0);
        this.manifestKey?.fill(0);
        this.dek = newDek;
        this.recordKey = newRecordKey;
        this.manifestKey = newManifestKey;
        newDek = null;
        newRecordKey = null;
        newManifestKey = null;
        this.touchActivity();
        return { rotated: true, keyVersion: nextKeyVersion };
      } finally {
        secretBuf.fill(0);
        if (kek) kek.fill(0);
        if (newDek) newDek.fill(0);
        if (newRecordKey) newRecordKey.fill(0);
        if (newManifestKey) newManifestKey.fill(0);
      }
    });
  }

  async restoreFromBackup(masterSecret) {
    return this.withVaultMutex(async () => {
      const backup = await this.safeReadEnvelope(this.backupFile);
      if (!backup.found) {
        throw makeError(404, 'BACKUP_NOT_FOUND', 'No encrypted vault backup is available.');
      }
      const secretBuf = normalizeMasterSecret(masterSecret);
      let kek;
      let dek;
      let recordKey;
      let manifestKey;
      try {
        kek = await deriveKek(secretBuf, backup.envelope.kdf);
        dek = unwrapDek(backup.envelope.dekWrap, kek, backup.envelope.kdf);
        const subkeys = deriveSubkeys(dek, Buffer.from(backup.envelope.kdf.salt, 'base64'));
        recordKey = subkeys.recordKey;
        manifestKey = subkeys.manifestKey;
        if (!verifyManifestMac(backup.envelope, manifestKey)) {
          throw makeError(500, 'VAULT_CORRUPTED', 'Backup manifest authentication failed.');
        }
        await this.persistEnvelopeWithBackup(backup.envelope, { writeBackup: false });
        this.zeroAndDropKeys();
        this.dek = dek;
        this.recordKey = recordKey;
        this.manifestKey = manifestKey;
        dek = null;
        recordKey = null;
        manifestKey = null;
        this.sessionAbortController = new AbortController();
        this.state = 'unlocked';
        this.corruptReason = null;
        this.touchActivity();
        return await this.getStatus();
      } finally {
        secretBuf.fill(0);
        if (kek) kek.fill(0);
        if (dek) dek.fill(0);
        if (recordKey) recordKey.fill(0);
        if (manifestKey) manifestKey.fill(0);
      }
    });
  }
}
