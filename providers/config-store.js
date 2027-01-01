import { readJson, writeJsonAtomic } from '../storage/atomic.js';
import { ensureDir, resolveInside } from '../storage/paths.js';
import { isValidModelId, makeProviderError } from './contract.js';
import { getProviderAdapter, listProviderAdapters } from './registry.js';

/**
 * Non-secret Provider Configuration Store (F2 Single Source of Truth).
 *
 * Persisted at `data/config/providers.json` (`0600`).
 * `providers.<providerId>.activeCredentialId` is the SOLE authoritative active credential
 * selection — the encrypted vault manifest does NOT duplicate this field.
 */

const DEFAULT_CONFIG = {
  schemaVersion: '1.0.0',
  activeProviderId: 'groq',
  providers: {
    groq: {
      modelId: 'llama-3.3-70b-versatile',
      activeCredentialId: null,
      temperature: 0.7,
      maxOutputTokens: 1200
    },
    gemini: {
      modelId: 'gemini-2.0-flash',
      activeCredentialId: null,
      temperature: 0.7,
      maxOutputTokens: 1200
    }
  },
  updatedAt: null
};

export class ProviderConfigStore {
  /**
   * @param {{ config: string }} layout
   */
  constructor(layout) {
    this.configDir = layout.config;
    this.configFile = resolveInside(this.configDir, 'providers.json');
    this.opChain = Promise.resolve();
    this.cache = null;
  }

  async withLock(fn) {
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

  normalize(raw) {
    const next = {
      schemaVersion: '1.0.0',
      activeProviderId: raw?.activeProviderId === 'gemini' ? 'gemini' : 'groq',
      providers: {},
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null
    };
    for (const adapter of listProviderAdapters()) {
      const pid = adapter.providerId;
      const src = raw?.providers?.[pid] || {};
      const def = DEFAULT_CONFIG.providers[pid];
      const temp = typeof src.temperature === 'number' && Number.isFinite(src.temperature)
        ? Math.min(1.5, Math.max(0, src.temperature))
        : def.temperature;
      const maxTok = Number.isInteger(src.maxOutputTokens)
        ? Math.min(4096, Math.max(128, src.maxOutputTokens))
        : def.maxOutputTokens;
      const modelId = isValidModelId(src.modelId) ? src.modelId : def.modelId;
      const activeCredentialId =
        typeof src.activeCredentialId === 'string' && /^cred_[a-zA-Z0-9_-]{6,64}$/.test(src.activeCredentialId)
          ? src.activeCredentialId
          : null;
      next.providers[pid] = {
        modelId,
        activeCredentialId,
        temperature: temp,
        maxOutputTokens: maxTok
      };
    }
    return next;
  }

  async load() {
    await ensureDir(this.configDir, 0o700);
    const raw = await readJson(this.configFile, null);
    this.cache = this.normalize(raw || DEFAULT_CONFIG);
    if (!raw) {
      await writeJsonAtomic(this.configFile, this.cache, { mode: 0o600 });
    }
    return this.cache;
  }

  getSnapshot() {
    const base = this.cache || this.normalize(DEFAULT_CONFIG);
    return JSON.parse(JSON.stringify(base));
  }

  async setActiveProvider(providerId) {
    getProviderAdapter(providerId); // throws if unregistered
    return this.withLock(async () => {
      const next = this.getSnapshot();
      next.activeProviderId = providerId;
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600, strictDirSync: true });
      this.cache = next;
      return this.getSnapshot();
    });
  }

  async updateProviderConfig(providerId, patch) {
    getProviderAdapter(providerId);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw makeProviderError(400, 'INVALID_INPUT', 'Provider config patch must be a JSON object.');
    }
    return this.withLock(async () => {
      const next = this.getSnapshot();
      const target = { ...next.providers[providerId] };

      if (patch.modelId !== undefined) {
        if (!isValidModelId(patch.modelId)) {
          throw makeProviderError(400, 'MODEL_UNSUPPORTED', 'Invalid model ID format.');
        }
        target.modelId = patch.modelId;
      }
      if (patch.temperature !== undefined) {
        if (typeof patch.temperature !== 'number' || !Number.isFinite(patch.temperature) || patch.temperature < 0 || patch.temperature > 1.5) {
          throw makeProviderError(400, 'INVALID_INPUT', 'temperature must be a number between 0 and 1.5.');
        }
        target.temperature = patch.temperature;
      }
      if (patch.maxOutputTokens !== undefined) {
        if (!Number.isInteger(patch.maxOutputTokens) || patch.maxOutputTokens < 128 || patch.maxOutputTokens > 4096) {
          throw makeProviderError(400, 'INVALID_INPUT', 'maxOutputTokens must be an integer between 128 and 4096.');
        }
        target.maxOutputTokens = patch.maxOutputTokens;
      }
      if (patch.makeActive === true) {
        next.activeProviderId = providerId;
      }

      next.providers[providerId] = target;
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600, strictDirSync: true });
      this.cache = next;
      return this.getSnapshot();
    });
  }

  async setActiveCredential(providerId, credentialId) {
    getProviderAdapter(providerId);
    if (credentialId !== null && (typeof credentialId !== 'string' || !/^cred_[a-zA-Z0-9_-]{6,64}$/.test(credentialId))) {
      throw makeProviderError(400, 'INVALID_CREDENTIAL_ID', 'Invalid credential ID format.');
    }
    return this.withLock(async () => {
      const next = this.getSnapshot();
      next.providers[providerId] = {
        ...next.providers[providerId],
        activeCredentialId: credentialId
      };
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600, strictDirSync: true });
      this.cache = next;
      return this.getSnapshot();
    });
  }

  /**
   * F2: Called by VaultService on credential deletion to prevent dangling references.
   */
  async clearCredentialReference(credentialId) {
    return this.withLock(async () => {
      const next = this.getSnapshot();
      let changed = false;
      for (const pid of Object.keys(next.providers)) {
        if (next.providers[pid].activeCredentialId === credentialId) {
          next.providers[pid] = {
            ...next.providers[pid],
            activeCredentialId: null
          };
          changed = true;
        }
      }
      if (changed) {
        next.updatedAt = new Date().toISOString();
        await writeJsonAtomic(this.configFile, next, { mode: 0o600, strictDirSync: true });
        this.cache = next;
      }
      return changed;
    });
  }
}
