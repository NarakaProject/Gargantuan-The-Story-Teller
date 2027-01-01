import {
  MAX_ATTEMPTS,
  PER_ATTEMPT_TIMEOUT_MS,
  TOTAL_DEADLINE_MS,
  makeProviderError,
  parseStructuredJsonOutput
} from './contract.js';
import { buildIntegrationPrompt } from './prompt-builder.js';
import { getProviderAdapter, listProviderAdapters } from './registry.js';

/**
 * Provider Orchestrator implementing M3's `IntegrationGenerationPort`.
 *
 * Guarantees:
 * - Zero credential leakage (keys decrypted strictly inside short-lived `withCredential` lease).
 * - Bounded concurrency semaphore (2 per provider, 4 global) with idempotent release.
 * - Combined AbortSignal (client disconnect + vault lock + shutdown + per-attempt/total deadlines).
 * - Conservative retry (max 2 attempts, transient 429/502/503/504/network only, zero retry on abort/401/400/bad JSON).
 * - Single explicit active credential per provider (F2; no silent pool fallback).
 */

const MAX_PER_PROVIDER = 2;
const MAX_GLOBAL = 4;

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
  /**
   * @param {import('../vault/service.js').VaultService} vaultService
   * @param {import('./config-store.js').ProviderConfigStore} configStore
   * @param {{
   *   logger?: any,
   *   adapters?: Map<string, any>,
   *   shutdownSignal?: AbortSignal,
   *   attemptTimeoutMs?: number,
   *   totalDeadlineMs?: number
   * }} [options]
   */
  constructor(vaultService, configStore, options = {}) {
    this.vaultService = vaultService;
    this.configStore = configStore;
    this.logger = options.logger || null;
    this.customAdapters = options.adapters || null;
    this.shutdownSignal = options.shutdownSignal || null;
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? PER_ATTEMPT_TIMEOUT_MS;
    this.totalDeadlineMs = options.totalDeadlineMs ?? TOTAL_DEADLINE_MS;

    this.globalInFlight = 0;
    this.providerInFlight = new Map();
  }

  /**
   * True when vault is unlocked AND active provider has an existing active credential.
   */
  isConfigured() {
    if (this.vaultService.state !== 'unlocked') return false;
    const cfg = this.configStore.getSnapshot();
    const active = cfg.providers[cfg.activeProviderId];
    if (!active || !active.activeCredentialId) return false;
    try {
      return Boolean(this.vaultService.getCredentialMeta(active.activeCredentialId));
    } catch {
      return false;
    }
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
    const providers = listProviderAdapters(this.customAdapters).map((adapter) => {
      const pid = adapter.providerId;
      const pcfg = cfg.providers[pid] || {};
      let activeCredential = null;
      let credentialStatus = 'missing';
      if (pcfg.activeCredentialId) {
        if (vaultStatus === 'unlocked') {
          const meta = this.vaultService.getCredentialMeta(pcfg.activeCredentialId);
          if (meta && meta.providerId === pid) {
            activeCredential = meta;
            credentialStatus = 'ready';
          } else {
            credentialStatus = 'credential_unavailable';
          }
        } else {
          credentialStatus = 'vault_locked';
        }
      }
      return {
        providerId: pid,
        displayName: adapter.displayName,
        isActive: cfg.activeProviderId === pid,
        capabilities: adapter.capabilities,
        seedModels: adapter.seedModels,
        config: {
          modelId: pcfg.modelId,
          temperature: pcfg.temperature,
          maxOutputTokens: pcfg.maxOutputTokens,
          activeCredentialId: pcfg.activeCredentialId
        },
        activeCredential,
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

  async testProvider(providerId, { modelId, signal } = {}) {
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const cfg = this.configStore.getSnapshot();
    const pcfg = cfg.providers[providerId];
    if (!pcfg?.activeCredentialId) {
      throw makeProviderError(400, 'CREDENTIAL_NOT_FOUND', `No active credential is selected for "${providerId}".`);
    }
    this.vaultService.requireUnlocked();
    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const timer = setTimeout(() => totalController.abort(new Error('timeout')), 20_000);
    timer.unref?.();
    try {
      return await this.vaultService.withCredential(pcfg.activeCredentialId, async (cred, vaultSignal) => {
        if (cred.providerId !== providerId) {
          throw makeProviderError(409, 'CREDENTIAL_PROVIDER_MISMATCH', 'Selected credential belongs to a different provider.');
        }
        const combined = combineSignals([signal, vaultSignal, this.shutdownSignal, totalController.signal]);
        const result = await adapter.healthCheck({
          apiKey: cred.apiKey,
          modelId: modelId || pcfg.modelId,
          signal: combined
        });
        this.vaultService.touchActivity();
        this.logger?.info('Provider health check completed', {
          providerId,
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

  async discoverModels(providerId, { signal } = {}) {
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const cfg = this.configStore.getSnapshot();
    const pcfg = cfg.providers[providerId];
    if (!pcfg?.activeCredentialId || this.vaultService.state !== 'unlocked') {
      return { providerId, source: 'seed', models: [...adapter.seedModels] };
    }
    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const timer = setTimeout(() => totalController.abort(new Error('timeout')), 20_000);
    timer.unref?.();
    try {
      const live = await this.vaultService.withCredential(pcfg.activeCredentialId, async (cred, vaultSignal) => {
        const combined = combineSignals([signal, vaultSignal, this.shutdownSignal, totalController.signal]);
        return adapter.listModels({ apiKey: cred.apiKey, signal: combined });
      });
      this.vaultService.touchActivity();
      return { providerId, source: 'live', models: live };
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  async generate(request) {
    const cfg = this.configStore.getSnapshot();
    const providerId = cfg.activeProviderId;
    const adapter = getProviderAdapter(providerId, this.customAdapters);
    const pcfg = cfg.providers[providerId];

    if (this.vaultService.state !== 'unlocked') {
      if (this.vaultService.state === 'uninitialized') {
        throw makeProviderError(428, 'VAULT_UNINITIALIZED', 'Credential vault has not been initialized yet.');
      }
      throw makeProviderError(423, 'VAULT_LOCKED', 'Credential vault is locked. Unlock it first.');
    }
    if (!pcfg?.activeCredentialId) {
      throw makeProviderError(400, 'CREDENTIAL_NOT_FOUND', `No active credential selected for provider "${providerId}".`);
    }

    const prompt = buildIntegrationPrompt(request);
    const release = this.acquirePermit(providerId);
    const totalController = new AbortController();
    const totalTimer = setTimeout(() => totalController.abort(new Error('total_deadline')), this.totalDeadlineMs);
    totalTimer.unref?.();
    const startedAt = Date.now();
    let attempt = 0;

    try {
      return await this.vaultService.withCredential(pcfg.activeCredentialId, async (cred, vaultSignal) => {
        if (cred.providerId !== providerId) {
          throw makeProviderError(409, 'CREDENTIAL_PROVIDER_MISMATCH', 'Selected credential belongs to a different provider.');
        }

        const baseSignal = combineSignals([request.signal, vaultSignal, this.shutdownSignal, totalController.signal]);
        let lastErr = null;

        for (attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
          if (baseSignal?.aborted) {
            throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider request was cancelled.');
          }
          const attemptController = new AbortController();
          const attemptTimer = setTimeout(() => attemptController.abort(new Error('attempt_timeout')), this.attemptTimeoutMs);
          attemptTimer.unref?.();
          const attemptSignal = combineSignals([baseSignal, attemptController.signal]);

          try {
            const rawRes = await adapter.generate({
              requestId: request.requestId,
              modelId: pcfg.modelId,
              prompt,
              temperature: pcfg.temperature,
              maxOutputTokens: pcfg.maxOutputTokens,
              apiKey: cred.apiKey,
              signal: attemptSignal
            });

            const parsed = parseStructuredJsonOutput(rawRes.rawText);
            this.vaultService.touchActivity();
            this.logger?.info('Provider generation succeeded', {
              requestId: request.requestId,
              providerId,
              modelId: rawRes.modelId,
              latencyMs: Date.now() - startedAt,
              retryCount: attempt - 1,
              usage: rawRes.usage
            });

            return {
              requestId: request.requestId,
              status: 'ok',
              output: {
                ...parsed.output,
                characterId: request.character.id
              },
              meta: {
                providerId,
                modelId: rawRes.modelId,
                promptVersion: prompt.promptVersion,
                contextManifestHash: prompt.contextManifestHash,
                finishReason: rawRes.finishReason,
                usage: rawRes.usage,
                latencyMs: rawRes.latencyMs,
                warnings: [...prompt.warnings, ...parsed.warnings],
                generatedAt: rawRes.generatedAt
              }
            };
          } catch (error) {
            lastErr = error;
            if (baseSignal?.aborted) {
              throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider request was cancelled.');
            }
            if (attemptController.signal.aborted && !error?.retryable) {
              throw makeProviderError(504, 'REQUEST_TIMEOUT', 'Provider request timed out.');
            }
            const canRetry = Boolean(error?.retryable) && attempt < MAX_ATTEMPTS && !baseSignal?.aborted;
            if (!canRetry) throw error;

            const remainingMs = this.totalDeadlineMs - (Date.now() - startedAt);
            const jitter = Math.floor(Math.random() * 250);
            const backoffMs = error.retryAfterMs ?? (750 + jitter);
            if (backoffMs >= remainingMs) throw error;
            await sleepWithAbort(backoffMs, baseSignal);
          } finally {
            clearTimeout(attemptTimer);
          }
        }

        throw lastErr || makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Provider request failed.');
      });
    } catch (error) {
      this.logger?.warn('Provider generation failed', {
        requestId: request.requestId,
        providerId,
        modelId: pcfg.modelId,
        latencyMs: Date.now() - startedAt,
        retryCount: Math.max(0, attempt - 1),
        errorCode: error.code || 'PROVIDER_ERROR'
      });
      throw error;
    } finally {
      clearTimeout(totalTimer);
      release();
    }
  }
}
