import {
  PER_ATTEMPT_TIMEOUT_MS,
  TOTAL_DEADLINE_MS,
  makeProviderError,
  parseStructuredJsonOutput
} from './contract.js';
import { buildIntegrationPrompt } from './prompt-builder.js';
import { getProviderAdapter, listProviderAdapters } from './registry.js';

/**
 * Provider Orchestrator with Credential Pool, Deterministic Round-Robin Rotation,
 * Optional-Key Local Providers, Bounded Model Discovery Caching & Deduplication (M4.2).
 */

const MAX_PER_PROVIDER = 2;
const MAX_GLOBAL = 4;
const MAX_POOL_ROTATION_ATTEMPTS = 8;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const TRANSIENT_COOLDOWN_MS = 30_000;
const DISCOVERY_CACHE_TTL_MS = 30_000;
const MAX_DISCOVERY_CACHE_ENTRIES = 64;

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeProviderError(499, 'REQUEST_CANCELLED', 'Request was cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeProviderError(499, 'REQUEST_CANCELLED', 'Request was cancelled.'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function combineSignals(signals) {
  const active = signals.filter(Boolean);
  if (active.length === 0) return null;
  if (active.length === 1) return active[0];
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(active);
  }
  const ac = new AbortController();
  for (const sig of active) {
    if (sig.aborted) {
      ac.abort(sig.reason);
      break;
    }
    sig.addEventListener('abort', () => ac.abort(sig.reason), { once: true });
  }
  return ac.signal;
}

export class ProviderOrchestrator {
  constructor(vaultService, configStore, options = {}) {
    this.vaultService = vaultService;
    this.configStore = configStore;
    this.logger = options.logger || null;
    this.customAdapters = options.adapters || null;
    this.shutdownSignal = options.shutdownSignal || null;
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? PER_ATTEMPT_TIMEOUT_MS;
    this.totalDeadlineMs = options.totalDeadlineMs ?? TOTAL_DEADLINE_MS;
    this.now = options.now || (() => Date.now());

    this.globalInFlight = 0;
    this.providerInFlight = new Map();
    this.selectionChain = Promise.resolve();
    this.discoveryCache = new Map();
    this.discoveryInFlight = new Map();
    this.discoveryCacheTtlMs = options.discoveryCacheTtlMs ?? DISCOVERY_CACHE_TTL_MS;
  }

  invalidateDiscoveryCache(providerId = null) {
    if (!providerId) {
      this.discoveryCache.clear();
      return;
    }
    const prefix = `${providerId}|`;
    for (const key of this.discoveryCache.keys()) {
      if (key.startsWith(prefix)) this.discoveryCache.delete(key);
    }
  }

  async withSelectionLock(fn) {
    const prev = this.selectionChain;
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this.selectionChain = prev.then(() => current);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  isCredentialEligible(meta, nowTs) {
    if (!meta.enabled) return false;
    if (meta.healthState === 'invalid') return false;
    if (meta.cooldownUntil && meta.cooldownUntil > nowTs) return false;
    return true;
  }

  getOrderedPoolCandidates(providerId, nowTs = this.now()) {
    if (this.vaultService.state !== 'unlocked') return [];
    const cfg = this.configStore.getSnapshot();
    const pcfg = cfg.providers[providerId];
    if (!pcfg || !pcfg.enabled) return [];

    const vaultCreds = this.vaultService.listCredentials(providerId);
    if (vaultCreds.length === 0) return [];

    const sortedEligible = vaultCreds
      .slice()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .filter((c) => this.isCredentialEligible(this.configStore.getCredentialMeta(c.id), nowTs));

    if (sortedEligible.length === 0) return [];

    if (pcfg.selectionMode === 'manual') {
      // Keep the user's selected key first when eligible, and fall back to other eligible keys
      // automatically if the primary key hits rate limit, quota, auth, or transient server failure.
      if (!pcfg.activeCredentialId) return sortedEligible;
      const chosenIdx = sortedEligible.findIndex((c) => c.id === pcfg.activeCredentialId);
      if (chosenIdx === -1) return sortedEligible;
      const chosen = sortedEligible[chosenIdx];
      return [chosen, ...sortedEligible.slice(0, chosenIdx), ...sortedEligible.slice(chosenIdx + 1)];
    }

    // Automatic deterministic round-robin across eligible pool credentials
    const start = pcfg.poolCursor % sortedEligible.length;
    return [...sortedEligible.slice(start), ...sortedEligible.slice(0, start)];
  }

  isConfigured() {
    const cfg = this.configStore.getSnapshot();
    const pid = cfg.activeProviderId;
    const pcfg = cfg.providers[pid];
    if (!pcfg || !pcfg.enabled || !pcfg.modelId) return false;
    let adapter;
    try {
      adapter = getProviderAdapter(pid, this.customAdapters);
    } catch {
      return false;
    }
    if (adapter.requiresBaseUrl && !pcfg.baseUrl) return false;
    if (adapter.apiKeyOptional) return true;
    if (this.vaultService.state !== 'unlocked') return false;
    return this.getOrderedPoolCandidates(pid).length > 0;
  }

  acquirePermit(providerId) {
    const provCount = this.providerInFlight.get(providerId) || 0;
    if (this.globalInFlight >= MAX_GLOBAL || provCount >= MAX_PER_PROVIDER) {
      throw makeProviderError(429, 'LOCAL_CONCURRENCY_LIMIT', 'Maximum concurrent AI requests reached. Wait and retry.');
    }
    this.globalInFlight += 1;
    this.providerInFlight.set(providerId, provCount + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.globalInFlight = Math.max(0, this.globalInFlight - 1);
      const cur = this.providerInFlight.get(providerId) || 0;
      if (cur <= 1) this.providerInFlight.delete(providerId);
      else this.providerInFlight.set(providerId, cur - 1);
    };
  }

  getPublicOverview() {
    const cfg = this.configStore.getSnapshot();
    const vaultStatus = this.vaultService.state;
    const nowTs = this.now();

    const providers = listProviderAdapters(this.customAdapters).map((adapter) => {
      const pid = adapter.providerId;
      const pcfg = cfg.providers[pid] || {};
      const vaultCreds = vaultStatus === 'unlocked' ? this.vaultService.listCredentials(pid) : [];
      const credentials = vaultCreds.map((c) => {
        const m = this.configStore.getCredentialMeta(c.id);
        const inCooldown = Boolean(m.cooldownUntil && m.cooldownUntil > nowTs);
        const effectiveHealth = !m.enabled
          ? 'disabled'
          : inCooldown && m.healthState !== 'invalid'
            ? m.healthState === 'temporarily_unavailable' ? 'temporarily_unavailable' : 'rate_limited'
            : m.healthState;
        return {
          ...c,
          enabled: m.enabled,
          healthState: effectiveHealth,
          rawHealthState: m.healthState,
          lastSuccessAt: m.lastSuccessAt,
          lastHealthCheckAt: m.lastHealthCheckAt,
          consecutiveFailures: m.consecutiveFailures,
          cooldownUntil: inCooldown ? new Date(m.cooldownUntil).toISOString() : null,
          lastErrorCode: m.lastErrorCode,
          isActive: pcfg.activeCredentialId === c.id
        };
      });

      const eligibleCount = this.getOrderedPoolCandidates(pid, nowTs).length;
      const isOptionalKey = Boolean(adapter.apiKeyOptional);
      let activeCredential = null;
      let credentialStatus = isOptionalKey ? 'optional' : 'missing';
      if (vaultStatus !== 'unlocked') {
        if (isOptionalKey) {
          credentialStatus = 'optional';
        } else {
          credentialStatus = pcfg.activeCredentialId || cfg.activeProviderId === pid ? 'vault_locked' : 'missing';
        }
      } else if (pcfg.selectionMode === 'auto') {
        credentialStatus = eligibleCount > 0 ? 'ready' : vaultCreds.length > 0 ? 'pool_exhausted' : (isOptionalKey ? 'optional' : 'missing');
        activeCredential = credentials[0] || null;
      } else if (pcfg.activeCredentialId) {
        const found = credentials.find((c) => c.id === pcfg.activeCredentialId);
        if (found) {
          activeCredential = found;
          credentialStatus = found.enabled && found.healthState !== 'invalid' && !found.cooldownUntil ? 'ready' : found.healthState;
        } else {
          credentialStatus = isOptionalKey ? 'optional' : 'credential_unavailable';
        }
      }

      return {
        providerId: pid,
        displayName: adapter.requiresBaseUrl ? (pcfg.displayName || adapter.displayName) : adapter.displayName,
        adapterType: adapter.adapterType || 'native',
        category: adapter.category || (adapter.requiresBaseUrl ? 'custom' : 'official'),
        protocol: adapter.protocol || adapter.adapterType || 'native',
        endpointScope: adapter.endpointScope || (adapter.requiresBaseUrl ? 'public_custom' : 'official'),
        requiresBaseUrl: Boolean(adapter.requiresBaseUrl),
        apiKeyOptional: isOptionalKey,
        supportsAttributionHeaders: Boolean(adapter.supportsAttributionHeaders),
        isActive: cfg.activeProviderId === pid,
        enabled: Boolean(pcfg.enabled),
        capabilities: adapter.capabilities,
        seedModels: adapter.seedModels,
        config: { ...pcfg },
        activeCredential,
        credentialCount: vaultCreds.length,
        eligibleCount,
        credentials,
        credentialStatus
      };
    });

    return {
      activeProviderId: cfg.activeProviderId,
      vaultState: vaultStatus,
      ready: this.isConfigured(),
      providers
    };
  }

  async recordSuccess(credId) {
    const nowIso = new Date(this.now()).toISOString();
    await this.configStore.recordCredentialOutcome(credId, {
      healthState: 'healthy',
      lastSuccessAt: nowIso,
      lastHealthCheckAt: nowIso,
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastErrorCode: null
    });
  }

  async recordFailure(credId, error) {
    const nowTs = this.now();
    const nowIso = new Date(nowTs).toISOString();
    const prev = this.configStore.getCredentialMeta(credId);
    const consecutiveFailures = (prev.consecutiveFailures || 0) + 1;

    if (error.code === 'INVALID_CREDENTIAL') {
      await this.configStore.recordCredentialOutcome(credId, {
        healthState: 'invalid',
        lastHealthCheckAt: nowIso,
        consecutiveFailures,
        cooldownUntil: null,
        lastErrorCode: error.code
      });
      return 'rotate';
    }
    if (error.code === 'PROVIDER_RATE_LIMITED') {
      const waitMs = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, error.retryAfterMs || DEFAULT_RATE_LIMIT_COOLDOWN_MS);
      await this.configStore.recordCredentialOutcome(credId, {
        healthState: 'rate_limited',
        lastHealthCheckAt: nowIso,
        consecutiveFailures,
        cooldownUntil: nowTs + waitMs,
        lastErrorCode: error.code
      });
      return 'rotate';
    }
    if (error.code === 'PROVIDER_UNAVAILABLE') {
      await this.configStore.recordCredentialOutcome(credId, {
        healthState: 'temporarily_unavailable',
        lastHealthCheckAt: nowIso,
        consecutiveFailures,
        cooldownUntil: nowTs + TRANSIENT_COOLDOWN_MS,
        lastErrorCode: error.code
      });
      return 'retry_or_rotate';
    }
    // Invalid request, model error, bad output, abort -> do NOT corrupt health state or blindly rotate
    return 'abort';
  }

  async testCredential(providerId, credentialId, { modelId, signal } = {}) {
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const cfg = this.configStore.getSnapshot();
    const pcfg = cfg.providers[providerId];
    this.vaultService.requireUnlocked();
    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const timer = setTimeout(() => totalController.abort(new Error('timeout')), 20_000);
    timer.unref?.();
    try {
      return await this.vaultService.withCredential(credentialId, async (cred, vaultSignal) => {
        if (cred.providerId !== providerId) {
          throw makeProviderError(409, 'CREDENTIAL_PROVIDER_MISMATCH', 'Selected credential belongs to a different provider.');
        }
        const combined = combineSignals([signal, vaultSignal, this.shutdownSignal, totalController.signal]);
        const result = await adapter.healthCheck({
          apiKey: cred.apiKey,
          modelId: modelId || pcfg.modelId,
          signal: combined,
          runtimeConfig: pcfg
        });
        const nowIso = new Date(this.now()).toISOString();
        if (result.ok) {
          await this.configStore.recordCredentialOutcome(credentialId, {
            healthState: 'healthy',
            lastHealthCheckAt: nowIso,
            consecutiveFailures: 0,
            cooldownUntil: null,
            lastErrorCode: null
          });
        } else if (result.errorCode === 'INVALID_CREDENTIAL') {
          await this.recordFailure(credentialId, { code: 'INVALID_CREDENTIAL' });
        } else if (result.errorCode === 'PROVIDER_RATE_LIMITED') {
          await this.recordFailure(credentialId, { code: 'PROVIDER_RATE_LIMITED' });
        } else if (result.errorCode === 'PROVIDER_UNAVAILABLE') {
          await this.recordFailure(credentialId, { code: 'PROVIDER_UNAVAILABLE' });
        } else {
          await this.configStore.recordCredentialOutcome(credentialId, {
            lastHealthCheckAt: nowIso,
            lastErrorCode: result.errorCode
          });
        }
        this.vaultService.touchActivity();
        this.logger?.info('Credential health check completed', {
          providerId,
          credentialId,
          ok: result.ok,
          status: result.status,
          latencyMs: result.latencyMs,
          errorCode: result.errorCode
        });
        return result;
      });
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  async testProvider(providerId, { modelId, signal } = {}) {
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const candidates = this.getOrderedPoolCandidates(providerId);
    const cfg = this.configStore.getSnapshot();
    const pcfg = cfg.providers[providerId];
    const fallbackId = pcfg?.activeCredentialId;
    const targetId = candidates[0]?.id || fallbackId;

    if (targetId && this.vaultService.state === 'unlocked') {
      return this.testCredential(providerId, targetId, { modelId, signal });
    }

    if (!adapter.apiKeyOptional) {
      throw makeProviderError(400, 'CREDENTIAL_NOT_FOUND', `No eligible credential is available for "${providerId}".`);
    }

    // Optional-key local provider connectivity check without requiring vault unlock or API key
    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const timer = setTimeout(() => totalController.abort(new Error('timeout')), 20_000);
    timer.unref?.();
    try {
      const combined = combineSignals([signal, this.shutdownSignal, totalController.signal]);
      const result = await adapter.healthCheck({
        apiKey: null,
        modelId: modelId || pcfg.modelId,
        signal: combined,
        runtimeConfig: pcfg
      });
      this.logger?.info('Local provider health check completed', {
        providerId,
        ok: result.ok,
        status: result.status,
        latencyMs: result.latencyMs,
        errorCode: result.errorCode
      });
      return result;
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  _normalizeDiscoveryModels(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const m of list) {
      if (!m || typeof m.id !== 'string' || !m.id.trim()) continue;
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      const item = {
        id: m.id,
        name: typeof m.displayName === 'string' && m.displayName.trim()
          ? m.displayName.trim()
          : (typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id),
        source: m.source === 'seed' ? 'seed' : 'live'
      };
      if (Number.isInteger(m.contextWindow) && m.contextWindow > 0) {
        item.contextWindow = m.contextWindow;
      }
      out.push(item);
    }
    return out;
  }

  _mapDiscoveryError(error) {
    const code = error?.code || 'PROVIDER_ERROR';
    if (code === 'DISCOVERY_UNSUPPORTED') return { status: 'unsupported', errorCode: code, message: error.message };
    if (code === 'INVALID_CREDENTIAL') return { status: 'auth_failed', errorCode: code, message: error.message };
    if (code === 'PROVIDER_RATE_LIMITED') return { status: 'rate_limited', errorCode: code, message: error.message };
    if (code === 'ENDPOINT_UNREACHABLE' || code === 'PROVIDER_UNAVAILABLE') {
      return { status: 'unreachable', errorCode: code, message: error.message };
    }
    return { status: 'error', errorCode: code, message: error.message || 'Model discovery failed.' };
  }

  async discoverModels(providerId, { refresh = false, signal } = {}) {
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const cfg = this.configStore.getSnapshot();
    const pcfg = cfg.providers[providerId] || {};
    const seedModels = this._normalizeDiscoveryModels(adapter.seedModels);

    if (adapter.requiresBaseUrl && !pcfg.baseUrl) {
      return {
        providerId,
        source: 'none',
        status: 'not_configured',
        cached: false,
        fetchedAt: null,
        errorCode: 'INVALID_ENDPOINT_URL',
        message: 'Configure a Base URL to discover models.',
        models: seedModels
      };
    }

    const candidates = this.getOrderedPoolCandidates(providerId);
    const candidateId = candidates[0]?.id || null;
    const isOptionalKey = Boolean(adapter.apiKeyOptional);

    if (!isOptionalKey && (this.vaultService.state !== 'unlocked' || !candidateId)) {
      return {
        providerId,
        source: seedModels.length > 0 ? 'seed' : 'none',
        status: this.vaultService.state !== 'unlocked' ? 'waiting_vault' : 'not_configured',
        cached: false,
        fetchedAt: null,
        errorCode: this.vaultService.state !== 'unlocked' ? 'VAULT_LOCKED' : 'CREDENTIAL_NOT_FOUND',
        message: this.vaultService.state !== 'unlocked'
          ? 'Unlock the credential vault to discover live models.'
          : 'Add a credential to discover live models.',
        models: seedModels
      };
    }

    const cacheKey = `${providerId}|${pcfg.baseUrl || ''}|${pcfg.allowLan ? '1' : '0'}|${candidateId || 'nokey'}`;
    const nowTs = this.now();

    if (!refresh && this.discoveryCacheTtlMs > 0) {
      const hit = this.discoveryCache.get(cacheKey);
      if (hit && hit.expiresAt > nowTs) {
        return { ...hit.payload, cached: true };
      }
    }

    if (this.discoveryInFlight.has(cacheKey)) {
      return this.discoveryInFlight.get(cacheKey);
    }

    const task = (async () => {
      const release = this.acquirePermit(providerId);
      const totalController = new AbortController();
      const timer = setTimeout(() => totalController.abort(new Error('timeout')), 20_000);
      timer.unref?.();
      try {
        let rawList;
        if (candidateId && this.vaultService.state === 'unlocked') {
          rawList = await this.vaultService.withCredential(candidateId, async (cred, vaultSignal) => {
            const combined = combineSignals([signal, vaultSignal, this.shutdownSignal, totalController.signal]);
            return adapter.listModels({ apiKey: cred.apiKey, signal: combined, runtimeConfig: pcfg });
          });
          this.vaultService.touchActivity();
        } else {
          const combined = combineSignals([signal, this.shutdownSignal, totalController.signal]);
          rawList = await adapter.listModels({ apiKey: null, signal: combined, runtimeConfig: pcfg });
        }

        const models = this._normalizeDiscoveryModels(rawList);
        const payload = {
          providerId,
          source: 'live',
          status: models.length > 0 ? 'ready' : 'empty',
          cached: false,
          fetchedAt: new Date(this.now()).toISOString(),
          errorCode: null,
          message: models.length === 0 ? 'The endpoint returned no models.' : null,
          models
        };

        if (this.discoveryCacheTtlMs > 0) {
          if (this.discoveryCache.size >= MAX_DISCOVERY_CACHE_ENTRIES) {
            const oldestKey = this.discoveryCache.keys().next().value;
            if (oldestKey !== undefined) this.discoveryCache.delete(oldestKey);
          }
          this.discoveryCache.set(cacheKey, { payload, expiresAt: this.now() + this.discoveryCacheTtlMs });
        }
        return payload;
      } catch (error) {
        const mapped = this._mapDiscoveryError(error);
        return {
          providerId,
          source: seedModels.length > 0 ? 'seed' : 'none',
          status: mapped.status,
          cached: false,
          fetchedAt: null,
          errorCode: mapped.errorCode,
          message: mapped.message,
          models: seedModels
        };
      } finally {
        clearTimeout(timer);
        release();
      }
    })();

    this.discoveryInFlight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (this.discoveryInFlight.get(cacheKey) === task) {
        this.discoveryInFlight.delete(cacheKey);
      }
    }
  }

  /**
   * Task-neutral structured execution engine (M5.0).
   * Reuses the active provider (or caller-specified providerId), credential pools,
   * round-robin rotation, cooldowns, optional-key local execution, timeouts,
   * concurrency permits, and AbortSignal propagation.
   *
   * @param {{
   *   requestId: string,
   *   task?: string,
   *   providerId?: string,
   *   prompt: { system: string, user: string, promptVersion?: string, contextManifestHash?: string, warnings?: string[] },
   *   parseOutput?: (rawText: string, rawRes: any) => { output: any, warnings?: string[] },
   *   temperature?: number,
   *   maxOutputTokens?: number,
   *   signal?: AbortSignal | null
   * }} options
   */
  async executeStructured(options) {
    const {
      requestId,
      task = 'generic_structured',
      prompt,
      parseOutput = (rawText) => ({ output: rawText, warnings: [] }),
      signal = null
    } = options || {};

    if (!prompt || typeof prompt.system !== 'string' || typeof prompt.user !== 'string') {
      throw makeProviderError(400, 'INVALID_INPUT', 'Structured execution requires prompt.system and prompt.user strings.');
    }

    const cfg = this.configStore.getSnapshot();
    const providerId = options?.providerId || cfg.activeProviderId;
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const pcfg = cfg.providers[providerId];
    const isOptionalKey = Boolean(adapter.apiKeyOptional);

    if (!isOptionalKey && this.vaultService.state !== 'unlocked') {
      if (this.vaultService.state === 'uninitialized') {
        throw makeProviderError(428, 'VAULT_UNINITIALIZED', 'Credential vault has not been initialized yet.');
      }
      throw makeProviderError(423, 'VAULT_LOCKED', 'Credential vault is locked. Unlock it first.');
    }
    if (!pcfg?.enabled) {
      throw makeProviderError(400, 'PROVIDER_DISABLED', `Provider "${providerId}" is currently disabled.`);
    }
    if (!pcfg.modelId) {
      throw makeProviderError(400, 'MODEL_UNSUPPORTED', `No model configured for provider "${providerId}".`);
    }

    const temperature = typeof options?.temperature === 'number' && Number.isFinite(options.temperature)
      ? Math.min(1.5, Math.max(0, options.temperature))
      : pcfg.temperature;
    const maxOutputTokens = Number.isInteger(options?.maxOutputTokens)
      ? Math.min(4096, Math.max(128, options.maxOutputTokens))
      : pcfg.maxOutputTokens;

    const candidates = await this.withSelectionLock(async () => {
      const list = this.getOrderedPoolCandidates(providerId);
      if (pcfg.selectionMode === 'auto' && list.length > 0) {
        await this.configStore.advancePoolCursor(providerId, pcfg.poolCursor + 1);
      }
      return list;
    });

    if (!isOptionalKey && candidates.length === 0) {
      throw makeProviderError(429, 'NO_ELIGIBLE_CREDENTIAL', `No eligible credential available for provider "${providerId}".`);
    }

    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const totalTimer = setTimeout(() => totalController.abort(new Error('total_deadline')), this.totalDeadlineMs);
    totalTimer.unref?.();
    const startedAt = Date.now();
    const maxTries = candidates.length > 0 ? Math.min(candidates.length, MAX_POOL_ROTATION_ATTEMPTS) : 1;
    let lastErr = null;
    let attemptsMade = 0;

    const buildMeta = (rawRes, credentialId, parsedWarnings) => ({
      task,
      providerId,
      credentialId,
      modelId: rawRes.modelId,
      promptVersion: prompt.promptVersion || null,
      contextManifestHash: prompt.contextManifestHash || null,
      finishReason: rawRes.finishReason,
      usage: rawRes.usage,
      latencyMs: rawRes.latencyMs,
      warnings: [...(Array.isArray(prompt.warnings) ? prompt.warnings : []), ...(Array.isArray(parsedWarnings) ? parsedWarnings : [])],
      generatedAt: rawRes.generatedAt
    });

    try {
      const baseSignal = combineSignals([signal, this.shutdownSignal, totalController.signal]);

      // Optional-key local execution when vault is locked or no credentials stored
      if (isOptionalKey && candidates.length === 0) {
        const attemptController = new AbortController();
        const attemptTimer = setTimeout(() => attemptController.abort(new Error('attempt_timeout')), this.attemptTimeoutMs);
        attemptTimer.unref?.();
        attemptsMade = 1;
        try {
          const attemptSignal = combineSignals([baseSignal, attemptController.signal]);
          const rawRes = await adapter.generate({
            requestId,
            modelId: pcfg.modelId,
            prompt,
            temperature,
            maxOutputTokens,
            apiKey: null,
            signal: attemptSignal,
            runtimeConfig: pcfg
          });
          const parsed = parseOutput(rawRes.rawText, rawRes);
          this.logger?.info('Local provider generation succeeded', {
            requestId,
            task,
            providerId,
            modelId: rawRes.modelId,
            latencyMs: Date.now() - startedAt,
            usage: rawRes.usage
          });
          return {
            requestId,
            status: 'ok',
            output: parsed.output,
            rawText: rawRes.rawText,
            meta: buildMeta(rawRes, null, parsed.warnings)
          };
        } catch (error) {
          if (baseSignal?.aborted || error?.code === 'REQUEST_CANCELLED') {
            throw makeProviderError(499, 'REQUEST_CANCELLED', error.message || 'Provider request cancelled.');
          }
          if (attemptController.signal.aborted) {
            throw makeProviderError(504, 'REQUEST_TIMEOUT', 'Provider request timed out.');
          }
          throw error;
        } finally {
          clearTimeout(attemptTimer);
        }
      }

      for (let idx = 0; idx < maxTries; idx += 1) {
        const candidate = candidates[idx];
        if (baseSignal?.aborted) {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider request was cancelled.');
        }

        const attemptController = new AbortController();
        const attemptTimer = setTimeout(() => attemptController.abort(new Error('attempt_timeout')), this.attemptTimeoutMs);
        attemptTimer.unref?.();
        attemptsMade += 1;

        try {
          const result = await this.vaultService.withCredential(candidate.id, async (cred, vaultSignal) => {
            if (cred.providerId !== providerId) {
              throw makeProviderError(409, 'CREDENTIAL_PROVIDER_MISMATCH', 'Credential belongs to a different provider.');
            }
            const attemptSignal = combineSignals([baseSignal, vaultSignal, attemptController.signal]);
            const rawRes = await adapter.generate({
              requestId,
              modelId: pcfg.modelId,
              prompt,
              temperature,
              maxOutputTokens,
              apiKey: cred.apiKey,
              signal: attemptSignal,
              runtimeConfig: pcfg
            });
            const parsed = parseOutput(rawRes.rawText, rawRes);
            return { rawRes, parsed };
          });

          await this.recordSuccess(candidate.id);
          this.vaultService.touchActivity();
          this.logger?.info('Provider generation succeeded', {
            requestId,
            task,
            providerId,
            credentialId: candidate.id,
            modelId: result.rawRes.modelId,
            latencyMs: Date.now() - startedAt,
            attempts: attemptsMade,
            usage: result.rawRes.usage
          });

          return {
            requestId,
            status: 'ok',
            output: result.parsed.output,
            rawText: result.rawRes.rawText,
            meta: buildMeta(result.rawRes, candidate.id, result.parsed.warnings)
          };
        } catch (error) {
          lastErr = error;
          if (baseSignal?.aborted || error?.code === 'REQUEST_CANCELLED' || error?.code === 'VAULT_LOCKED') {
            throw makeProviderError(
              error?.code === 'VAULT_LOCKED' ? 423 : 499,
              error?.code === 'VAULT_LOCKED' ? 'VAULT_LOCKED' : 'REQUEST_CANCELLED',
              error.message || 'Provider request cancelled.'
            );
          }
          if (attemptController.signal.aborted) {
            throw makeProviderError(504, 'REQUEST_TIMEOUT', 'Provider request timed out.');
          }

          const action = await this.recordFailure(candidate.id, error);
          const hasNext = idx + 1 < maxTries;
          if (action === 'abort' || !hasNext) {
            if (!hasNext && maxTries > 1 && action !== 'abort') {
              throw makeProviderError(
                error.statusCode || 429,
                error.code || 'POOL_EXHAUSTED',
                `All available API keys (${maxTries}) for "${providerId}" failed or are rate-limited. Wait briefly or add another key.`
              );
            }
            throw error;
          }
          if (action === 'retry_or_rotate') {
            const remaining = this.totalDeadlineMs - (Date.now() - startedAt);
            const delayMs = Math.min(750 + Math.floor(Math.random() * 200), Math.max(0, remaining - 100));
            if (delayMs > 0) await sleepWithAbort(delayMs, baseSignal);
          }
        } finally {
          clearTimeout(attemptTimer);
        }
      }

      throw lastErr || makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Provider request failed.');
    } catch (error) {
      this.logger?.warn('Provider generation failed', {
        requestId,
        task,
        providerId,
        modelId: pcfg.modelId,
        latencyMs: Date.now() - startedAt,
        attempts: attemptsMade,
        errorCode: error.code || 'PROVIDER_ERROR'
      });
      throw error;
    } finally {
      clearTimeout(totalTimer);
      release();
    }
  }

  /**
   * Task-neutral streaming structured execution engine (M6.0).
   *
   * Reuses provider selection, credential pools, round-robin rotation, cooldowns,
   * optional-key local execution, concurrency permits, vault leases, timeouts,
   * and AbortSignal composition.
   *
   * Normalized event types emitted to `onEvent`:
   *   - `{ type: 'start', requestId, providerId, modelId, deliveryMode }`
   *   - `{ type: 'text_delta', text }`
   *   - `{ type: 'usage', usage }`
   *   - `{ type: 'warning', message }`
   *   - `{ type: 'complete', deliveryMode, finishReason, usage, modelId, providerId, latencyMs }`
   *   - `{ type: 'error', code, message, statusCode }`
   *
   * Guarantees:
   * - Never rotates credentials or falls back to non-streaming AFTER any `text_delta` is emitted.
   * - Never exposes API keys, auth headers, or raw transport metadata in events.
   * - Runs `parseOutput` against the complete accumulated raw response before returning.
   */
  async executeStructuredStream(options) {
    const {
      requestId,
      task = 'generic_structured_stream',
      prompt,
      parseOutput = (rawText) => ({ output: rawText, warnings: [] }),
      signal = null,
      onEvent = () => {}
    } = options || {};

    if (!prompt || typeof prompt.system !== 'string' || typeof prompt.user !== 'string') {
      throw makeProviderError(400, 'INVALID_INPUT', 'Streaming execution requires prompt.system and prompt.user strings.');
    }

    const cfg = this.configStore.getSnapshot();
    const providerId = options?.providerId || cfg.activeProviderId;
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const pcfg = cfg.providers[providerId];
    const isOptionalKey = Boolean(adapter.apiKeyOptional);

    if (!isOptionalKey && this.vaultService.state !== 'unlocked') {
      if (this.vaultService.state === 'uninitialized') {
        throw makeProviderError(428, 'VAULT_UNINITIALIZED', 'Credential vault has not been initialized yet.');
      }
      throw makeProviderError(423, 'VAULT_LOCKED', 'Credential vault is locked. Unlock it first.');
    }
    if (!pcfg?.enabled) {
      throw makeProviderError(400, 'PROVIDER_DISABLED', `Provider "${providerId}" is currently disabled.`);
    }
    if (!pcfg.modelId) {
      throw makeProviderError(400, 'MODEL_UNSUPPORTED', `No model configured for provider "${providerId}".`);
    }

    const supportsNativeStream = typeof adapter.generateStream === 'function' && adapter.capabilities?.streaming !== false;
    const deliveryMode = supportsNativeStream ? 'stream' : 'fallback_non_streaming';

    const temperature = typeof options?.temperature === 'number' && Number.isFinite(options.temperature)
      ? Math.min(1.5, Math.max(0, options.temperature))
      : pcfg.temperature;
    const maxOutputTokens = Number.isInteger(options?.maxOutputTokens)
      ? Math.min(4096, Math.max(128, options.maxOutputTokens))
      : pcfg.maxOutputTokens;

    const candidates = await this.withSelectionLock(async () => {
      const list = this.getOrderedPoolCandidates(providerId);
      if (pcfg.selectionMode === 'auto' && list.length > 0) {
        await this.configStore.advancePoolCursor(providerId, pcfg.poolCursor + 1);
      }
      return list;
    });

    if (!isOptionalKey && candidates.length === 0) {
      throw makeProviderError(429, 'NO_ELIGIBLE_CREDENTIAL', `No eligible credential available for provider "${providerId}".`);
    }

    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const totalTimer = setTimeout(() => totalController.abort(new Error('total_deadline')), this.totalDeadlineMs);
    totalTimer.unref?.();
    const startedAt = Date.now();
    const maxTries = candidates.length > 0 ? Math.min(candidates.length, MAX_POOL_ROTATION_ATTEMPTS) : 1;
    let lastErr = null;
    let attemptsMade = 0;
    let emittedAnyDelta = false;
    let startEmitted = false;

    const emitStart = () => {
      if (startEmitted) return;
      startEmitted = true;
      onEvent({
        type: 'start',
        requestId,
        providerId,
        modelId: pcfg.modelId,
        deliveryMode
      });
      if (!supportsNativeStream) {
        onEvent({
          type: 'warning',
          message: `Provider "${providerId}" does not support native streaming; using non-streaming fallback.`
        });
      }
    };

    const emitDelta = (text) => {
      if (!text) return;
      emittedAnyDelta = true;
      onEvent({ type: 'text_delta', text });
    };

    const emitUsage = (usage) => {
      if (!usage) return;
      onEvent({ type: 'usage', usage });
    };

    const buildMeta = (rawRes, credentialId, parsedWarnings) => ({
      task,
      providerId,
      credentialId,
      modelId: rawRes.modelId,
      deliveryMode,
      promptVersion: prompt.promptVersion || null,
      contextManifestHash: prompt.contextManifestHash || null,
      finishReason: rawRes.finishReason,
      usage: rawRes.usage,
      latencyMs: rawRes.latencyMs,
      warnings: [
        ...(Array.isArray(prompt.warnings) ? prompt.warnings : []),
        ...(!supportsNativeStream ? [`Provider "${providerId}" used non-streaming fallback.`] : []),
        ...(Array.isArray(parsedWarnings) ? parsedWarnings : [])
      ],
      generatedAt: rawRes.generatedAt
    });

    const invokeAdapter = async ({ apiKey, attemptSignal }) => {
      if (supportsNativeStream) {
        return adapter.generateStream({
          requestId,
          modelId: pcfg.modelId,
          prompt,
          temperature,
          maxOutputTokens,
          apiKey,
          signal: attemptSignal,
          runtimeConfig: pcfg,
          onTextDelta: emitDelta,
          onUsage: emitUsage
        });
      }
      const rawRes = await adapter.generate({
        requestId,
        modelId: pcfg.modelId,
        prompt,
        temperature,
        maxOutputTokens,
        apiKey,
        signal: attemptSignal,
        runtimeConfig: pcfg
      });
      if (rawRes.usage) emitUsage(rawRes.usage);
      if (rawRes.rawText) emitDelta(rawRes.rawText);
      return rawRes;
    };

    try {
      const baseSignal = combineSignals([signal, this.shutdownSignal, totalController.signal]);
      emitStart();

      // Optional-key local execution when vault is locked or no credentials stored
      if (isOptionalKey && candidates.length === 0) {
        const attemptController = new AbortController();
        const attemptTimer = setTimeout(() => attemptController.abort(new Error('attempt_timeout')), this.attemptTimeoutMs);
        attemptTimer.unref?.();
        attemptsMade = 1;
        try {
          const attemptSignal = combineSignals([baseSignal, attemptController.signal]);
          const rawRes = await invokeAdapter({ apiKey: null, attemptSignal });
          const parsed = parseOutput(rawRes.rawText, rawRes);
          onEvent({
            type: 'complete',
            deliveryMode,
            finishReason: rawRes.finishReason,
            usage: rawRes.usage,
            modelId: rawRes.modelId,
            providerId,
            latencyMs: Date.now() - startedAt
          });
          this.logger?.info('Local provider stream succeeded', {
            requestId,
            task,
            providerId,
            modelId: rawRes.modelId,
            deliveryMode,
            latencyMs: Date.now() - startedAt,
            usage: rawRes.usage
          });
          return {
            requestId,
            status: 'ok',
            deliveryMode,
            output: parsed.output,
            rawText: rawRes.rawText,
            meta: buildMeta(rawRes, null, parsed.warnings)
          };
        } catch (error) {
          if (baseSignal?.aborted || error?.code === 'REQUEST_CANCELLED') {
            throw makeProviderError(499, 'REQUEST_CANCELLED', error.message || 'Provider stream cancelled.');
          }
          if (attemptController.signal.aborted) {
            throw makeProviderError(504, 'REQUEST_TIMEOUT', 'Provider stream timed out.');
          }
          throw error;
        } finally {
          clearTimeout(attemptTimer);
        }
      }

      for (let idx = 0; idx < maxTries; idx += 1) {
        const candidate = candidates[idx];
        if (baseSignal?.aborted) {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider stream was cancelled.');
        }

        const attemptController = new AbortController();
        const attemptTimer = setTimeout(() => attemptController.abort(new Error('attempt_timeout')), this.attemptTimeoutMs);
        attemptTimer.unref?.();
        attemptsMade += 1;

        try {
          const result = await this.vaultService.withCredential(candidate.id, async (cred, vaultSignal) => {
            if (cred.providerId !== providerId) {
              throw makeProviderError(409, 'CREDENTIAL_PROVIDER_MISMATCH', 'Credential belongs to a different provider.');
            }
            const attemptSignal = combineSignals([baseSignal, vaultSignal, attemptController.signal]);
            const rawRes = await invokeAdapter({ apiKey: cred.apiKey, attemptSignal });
            const parsed = parseOutput(rawRes.rawText, rawRes);
            return { rawRes, parsed };
          });

          await this.recordSuccess(candidate.id);
          this.vaultService.touchActivity();
          onEvent({
            type: 'complete',
            deliveryMode,
            finishReason: result.rawRes.finishReason,
            usage: result.rawRes.usage,
            modelId: result.rawRes.modelId,
            providerId,
            latencyMs: Date.now() - startedAt
          });
          this.logger?.info('Provider stream succeeded', {
            requestId,
            task,
            providerId,
            credentialId: candidate.id,
            modelId: result.rawRes.modelId,
            deliveryMode,
            latencyMs: Date.now() - startedAt,
            attempts: attemptsMade,
            usage: result.rawRes.usage
          });

          return {
            requestId,
            status: 'ok',
            deliveryMode,
            output: result.parsed.output,
            rawText: result.rawRes.rawText,
            meta: buildMeta(result.rawRes, candidate.id, result.parsed.warnings)
          };
        } catch (error) {
          lastErr = error;
          if (baseSignal?.aborted || error?.code === 'REQUEST_CANCELLED' || error?.code === 'VAULT_LOCKED') {
            throw makeProviderError(
              error?.code === 'VAULT_LOCKED' ? 423 : 499,
              error?.code === 'VAULT_LOCKED' ? 'VAULT_LOCKED' : 'REQUEST_CANCELLED',
              error.message || 'Provider stream cancelled.'
            );
          }
          if (attemptController.signal.aborted) {
            throw makeProviderError(504, 'REQUEST_TIMEOUT', 'Provider stream timed out.');
          }

          const action = await this.recordFailure(candidate.id, error);
          const hasNext = idx + 1 < maxTries;
          // NEVER rotate after emitting partial text deltas to the player!
          if (emittedAnyDelta || action === 'abort' || !hasNext) {
            if (!emittedAnyDelta && !hasNext && maxTries > 1 && action !== 'abort') {
              throw makeProviderError(
                error.statusCode || 429,
                error.code || 'POOL_EXHAUSTED',
                `All available API keys (${maxTries}) for "${providerId}" failed or are rate-limited. Wait briefly or add another key.`
              );
            }
            throw error;
          }
          onEvent({
            type: 'warning',
            code: 'KEY_ROTATED',
            message: `Switched to backup API key (${idx + 2}/${maxTries}).`
          });
          if (action === 'retry_or_rotate') {
            const remaining = this.totalDeadlineMs - (Date.now() - startedAt);
            const delayMs = Math.min(750 + Math.floor(Math.random() * 200), Math.max(0, remaining - 100));
            if (delayMs > 0) await sleepWithAbort(delayMs, baseSignal);
          }
        } finally {
          clearTimeout(attemptTimer);
        }
      }

      throw lastErr || makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Provider stream failed.');
    } catch (error) {
      onEvent({
        type: 'error',
        code: error.code || 'PROVIDER_ERROR',
        message: error.message || 'Provider stream failed.',
        statusCode: error.statusCode || 502
      });
      this.logger?.warn('Provider stream failed', {
        requestId,
        task,
        providerId,
        modelId: pcfg.modelId,
        deliveryMode,
        latencyMs: Date.now() - startedAt,
        attempts: attemptsMade,
        emittedAnyDelta,
        errorCode: error.code || 'PROVIDER_ERROR'
      });
      throw error;
    } finally {
      clearTimeout(totalTimer);
      release();
    }
  }

  /**
   * M3 Character Integration convenience wrapper around executeStructured().
   */
  async generate(request) {
    const prompt = buildIntegrationPrompt(request);
    const res = await this.executeStructured({
      requestId: request.requestId,
      task: request.task || 'character_integration_draft',
      prompt,
      parseOutput: (rawText) => parseStructuredJsonOutput(rawText),
      signal: request.signal
    });
    return {
      requestId: res.requestId,
      status: 'ok',
      output: {
        ...res.output,
        characterId: request.character.id
      },
      meta: {
        providerId: res.meta.providerId,
        credentialId: res.meta.credentialId,
        modelId: res.meta.modelId,
        promptVersion: res.meta.promptVersion,
        contextManifestHash: res.meta.contextManifestHash,
        finishReason: res.meta.finishReason,
        usage: res.meta.usage,
        latencyMs: res.meta.latencyMs,
        warnings: res.meta.warnings,
        generatedAt: res.meta.generatedAt
      }
    };
  }
}
