import { readJson, writeJsonAtomic } from '../storage/atomic.js';
import { ensureDir, resolveInside } from '../storage/paths.js';
import { isValidModelId, makeProviderError } from './contract.js';
import {
  normalizeAnthropicBaseUrl,
  normalizeOllamaBaseUrl,
  normalizeOpenAiCompatibleBaseUrl
} from './endpoint-validator.js';
import { getProviderAdapter, listProviderAdapters } from './registry.js';

/**
 * Non-secret Provider Configuration & Credential Pool Metadata Store (M4.2).
 *
 * Schema v1.2.0 (backward-compatible deterministic idempotent migration from v1.0.0 / v1.1.0):
 * - Preserves existing `activeProviderId`, `modelId`, `temperature`, `maxOutputTokens`,
 *   `activeCredentialId`, `selectionMode`, `poolCursor`, and `credentialMeta`.
 * - Adds `anthropic_compatible` (custom HTTPS Messages API gateway), `ollama` (local native API),
 *   and `local_openai_compatible` (local OpenAI-compatible server).
 * - Adds `allowLan: false` default opt-in for local providers.
 * - Never persists plaintext API keys.
 */

const VALID_CRED_ID_RE = /^cred_[a-zA-Z0-9_-]{6,64}$/;
const VALID_HEALTH_STATES = new Set(['unknown', 'healthy', 'rate_limited', 'temporarily_unavailable', 'invalid']);
export const PROVIDER_CONFIG_SCHEMA_VERSION = '1.2.0';

const DEFAULT_PROVIDER_SETTINGS = {
  groq: { enabled: true, modelId: 'llama-3.3-70b-versatile', temperature: 0.7, maxOutputTokens: 1200 },
  gemini: { enabled: true, modelId: 'gemini-2.0-flash', temperature: 0.7, maxOutputTokens: 1200 },
  openai: { enabled: false, modelId: 'gpt-4o-mini', temperature: 0.7, maxOutputTokens: 1200 },
  openrouter: { enabled: false, modelId: 'openai/gpt-4o-mini', temperature: 0.7, maxOutputTokens: 1200, httpReferer: '', xTitle: '' },
  anthropic: { enabled: false, modelId: 'claude-3-5-sonnet-20241022', temperature: 0.7, maxOutputTokens: 1200 },
  openai_compatible: { enabled: false, displayName: 'Custom OpenAI-Compatible', baseUrl: '', modelId: '', temperature: 0.7, maxOutputTokens: 1200 },
  anthropic_compatible: { enabled: false, displayName: 'Custom Anthropic Messages', baseUrl: '', modelId: '', temperature: 0.7, maxOutputTokens: 1200 },
  ollama: { enabled: false, displayName: 'Ollama (Local)', baseUrl: 'http://localhost:11434', allowLan: false, modelId: '', temperature: 0.7, maxOutputTokens: 1200 },
  local_openai_compatible: { enabled: false, displayName: 'Local OpenAI-Compatible', baseUrl: 'http://localhost:1234/v1', allowLan: false, modelId: '', temperature: 0.7, maxOutputTokens: 1200 }
};

function normalizeBaseUrlForAdapter(adapter, rawUrl, allowLan = false) {
  const options = {
    endpointScope: adapter.endpointScope === 'local' ? 'local' : 'public_custom',
    allowLan: Boolean(allowLan)
  };
  if (adapter.protocol === 'anthropic_messages') {
    return normalizeAnthropicBaseUrl(rawUrl, options);
  }
  if (adapter.protocol === 'ollama_native') {
    return normalizeOllamaBaseUrl(rawUrl, options);
  }
  return normalizeOpenAiCompatibleBaseUrl(rawUrl, options);
}

function defaultCredMeta() {
  return {
    enabled: true,
    healthState: 'unknown',
    lastSuccessAt: null,
    lastHealthCheckAt: null,
    consecutiveFailures: 0,
    cooldownUntil: null,
    lastErrorCode: null
  };
}

function normalizeCredMeta(raw) {
  if (!raw || typeof raw !== 'object') return defaultCredMeta();
  return {
    enabled: raw.enabled !== false,
    healthState: VALID_HEALTH_STATES.has(raw.healthState) ? raw.healthState : 'unknown',
    lastSuccessAt: typeof raw.lastSuccessAt === 'string' ? raw.lastSuccessAt : null,
    lastHealthCheckAt: typeof raw.lastHealthCheckAt === 'string' ? raw.lastHealthCheckAt : null,
    consecutiveFailures: Number.isInteger(raw.consecutiveFailures) && raw.consecutiveFailures >= 0 ? raw.consecutiveFailures : 0,
    cooldownUntil: Number.isFinite(raw.cooldownUntil) ? raw.cooldownUntil : null,
    lastErrorCode: typeof raw.lastErrorCode === 'string' ? raw.lastErrorCode : null
  };
}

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
    const adapters = listProviderAdapters();
    const validIds = new Set(adapters.map((a) => a.providerId));
    const activeProviderId = validIds.has(raw?.activeProviderId) ? raw.activeProviderId : 'groq';

    const next = {
      schemaVersion: PROVIDER_CONFIG_SCHEMA_VERSION,
      activeProviderId,
      providers: {},
      credentialMeta: {},
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null
    };

    for (const adapter of adapters) {
      const pid = adapter.providerId;
      const src = raw?.providers?.[pid] || {};
      const def = DEFAULT_PROVIDER_SETTINGS[pid];
      const temp = typeof src.temperature === 'number' && Number.isFinite(src.temperature)
        ? Math.min(1.5, Math.max(0, src.temperature))
        : def.temperature;
      const maxTok = Number.isInteger(src.maxOutputTokens)
        ? Math.min(4096, Math.max(128, src.maxOutputTokens))
        : def.maxOutputTokens;
      const modelId = src.modelId === '' ? '' : (isValidModelId(src.modelId) ? src.modelId : def.modelId);
      const activeCredentialId =
        typeof src.activeCredentialId === 'string' && VALID_CRED_ID_RE.test(src.activeCredentialId)
          ? src.activeCredentialId
          : null;
      const selectionMode = src.selectionMode === 'auto' ? 'auto' : 'manual';
      const poolCursor = Number.isInteger(src.poolCursor) && src.poolCursor >= 0 ? src.poolCursor : 0;

      const entry = {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : def.enabled,
        selectionMode,
        modelId,
        activeCredentialId,
        poolCursor,
        temperature: temp,
        maxOutputTokens: maxTok
      };

      if (adapter.requiresBaseUrl) {
        entry.displayName = typeof src.displayName === 'string' && src.displayName.trim()
          ? src.displayName.trim().slice(0, 80)
          : def.displayName;
        entry.baseUrl = typeof src.baseUrl === 'string' && src.baseUrl.trim() !== ''
          ? src.baseUrl.trim()
          : (src.baseUrl === '' ? '' : def.baseUrl);
      }
      if (adapter.endpointScope === 'local') {
        entry.allowLan = typeof src.allowLan === 'boolean' ? src.allowLan : false;
      }
      if (pid === 'openrouter') {
        entry.httpReferer = typeof src.httpReferer === 'string' ? src.httpReferer.trim().slice(0, 256) : '';
        entry.xTitle = typeof src.xTitle === 'string' ? src.xTitle.trim().slice(0, 100) : '';
      }
      next.providers[pid] = entry;
    }

    if (raw?.credentialMeta && typeof raw.credentialMeta === 'object' && !Array.isArray(raw.credentialMeta)) {
      for (const [cid, meta] of Object.entries(raw.credentialMeta)) {
        if (VALID_CRED_ID_RE.test(cid)) {
          next.credentialMeta[cid] = normalizeCredMeta(meta);
        }
      }
    }

    return next;
  }

  async load() {
    await ensureDir(this.configDir, 0o700);
    const raw = await readJson(this.configFile, null);
    this.cache = this.normalize(raw || {});
    // Persist initial file or idempotent 1.0.0 / 1.1.0 -> 1.2.0 migration without discarding user data
    if (!raw || raw.schemaVersion !== PROVIDER_CONFIG_SCHEMA_VERSION) {
      await writeJsonAtomic(this.configFile, this.cache, { mode: 0o600 });
    }
    return this.cache;
  }

  getSnapshot() {
    const base = this.cache || this.normalize({});
    return JSON.parse(JSON.stringify(base));
  }

  getCredentialMeta(credId) {
    const snap = this.cache || this.normalize({});
    return snap.credentialMeta[credId] ? { ...snap.credentialMeta[credId] } : defaultCredMeta();
  }

  async setActiveProvider(providerId) {
    getProviderAdapter(providerId);
    return this.withLock(async () => {
      const next = this.getSnapshot();
      next.activeProviderId = providerId;
      next.providers[providerId] = { ...next.providers[providerId], enabled: true };
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600, strictDirSync: true });
      this.cache = next;
      return this.getSnapshot();
    });
  }

  async updateProviderConfig(providerId, patch) {
    const adapter = getProviderAdapter(providerId);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw makeProviderError(400, 'INVALID_INPUT', 'Provider config patch must be a JSON object.');
    }
    return this.withLock(async () => {
      const next = this.getSnapshot();
      const target = { ...next.providers[providerId] };
      const def = DEFAULT_PROVIDER_SETTINGS[providerId];

      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') {
          throw makeProviderError(400, 'INVALID_INPUT', 'enabled must be a boolean.');
        }
        target.enabled = patch.enabled;
      }
      if (patch.selectionMode !== undefined) {
        if (patch.selectionMode !== 'manual' && patch.selectionMode !== 'auto') {
          throw makeProviderError(400, 'INVALID_INPUT', 'selectionMode must be "manual" or "auto".');
        }
        target.selectionMode = patch.selectionMode;
      }
      if (patch.modelId !== undefined) {
        if (patch.modelId !== '' && !isValidModelId(patch.modelId)) {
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
      if (adapter.endpointScope === 'local' && patch.allowLan !== undefined) {
        if (typeof patch.allowLan !== 'boolean') {
          throw makeProviderError(400, 'INVALID_INPUT', 'allowLan must be a boolean.');
        }
        target.allowLan = patch.allowLan;
      }
      if (adapter.requiresBaseUrl) {
        if (patch.displayName !== undefined) {
          target.displayName = typeof patch.displayName === 'string' && patch.displayName.trim()
            ? patch.displayName.trim().slice(0, 80)
            : def.displayName;
        }
        if (patch.baseUrl !== undefined) {
          const clean = typeof patch.baseUrl === 'string' ? patch.baseUrl.trim() : '';
          target.baseUrl = clean === '' ? '' : normalizeBaseUrlForAdapter(adapter, clean, Boolean(target.allowLan));
        } else if (adapter.endpointScope === 'local' && patch.allowLan === false && target.baseUrl) {
          // Ensure disabling LAN opt-in cannot leave a private LAN baseUrl active
          normalizeBaseUrlForAdapter(adapter, target.baseUrl, false);
        }
      }
      if (providerId === 'openrouter') {
        if (patch.httpReferer !== undefined) {
          const ref = typeof patch.httpReferer === 'string' ? patch.httpReferer.trim() : '';
          if (ref && !/^https?:\/\//i.test(ref)) {
            throw makeProviderError(400, 'INVALID_INPUT', 'httpReferer must start with http:// or https://.');
          }
          target.httpReferer = ref.slice(0, 256);
        }
        if (patch.xTitle !== undefined) {
          target.xTitle = typeof patch.xTitle === 'string' ? patch.xTitle.trim().slice(0, 100) : '';
        }
      }
      if (patch.makeActive === true) {
        next.activeProviderId = providerId;
        target.enabled = true;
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
    if (credentialId !== null && (typeof credentialId !== 'string' || !VALID_CRED_ID_RE.test(credentialId))) {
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

  async setCredentialEnabled(credId, enabled) {
    if (!VALID_CRED_ID_RE.test(credId)) {
      throw makeProviderError(400, 'INVALID_CREDENTIAL_ID', 'Invalid credential ID.');
    }
    return this.withLock(async () => {
      const next = this.getSnapshot();
      const cur = normalizeCredMeta(next.credentialMeta[credId]);
      next.credentialMeta[credId] = {
        ...cur,
        enabled: Boolean(enabled)
      };
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600, strictDirSync: true });
      this.cache = next;
      return { ...next.credentialMeta[credId] };
    });
  }

  async recordCredentialOutcome(credId, patch) {
    if (!VALID_CRED_ID_RE.test(credId)) return null;
    return this.withLock(async () => {
      const next = this.getSnapshot();
      const cur = normalizeCredMeta(next.credentialMeta[credId]);
      next.credentialMeta[credId] = normalizeCredMeta({ ...cur, ...patch });
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600 });
      this.cache = next;
      return { ...next.credentialMeta[credId] };
    });
  }

  async advancePoolCursor(providerId, nextCursor) {
    return this.withLock(async () => {
      const next = this.getSnapshot();
      if (!next.providers[providerId]) return;
      next.providers[providerId] = {
        ...next.providers[providerId],
        poolCursor: Number.isInteger(nextCursor) && nextCursor >= 0 ? nextCursor : 0
      };
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.configFile, next, { mode: 0o600 });
      this.cache = next;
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
      if (next.credentialMeta[credentialId]) {
        delete next.credentialMeta[credentialId];
        changed = true;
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
