import {
  MAX_RESPONSE_BYTES,
  isValidModelId,
  makeProviderError,
  normalizeHttpError,
  readBoundedUtf8Stream
} from '../contract.js';
import { buildOllamaChatUrl, buildOllamaTagsUrl } from '../endpoint-validator.js';
import { createSafeFetch } from '../safe-http.js';
import { consumeOllamaNdjsonStream } from '../stream-parsers.js';

const PASSTHROUGH_ERROR_CODES = new Set([
  'INVALID_ENDPOINT_URL',
  'BLOCKED_ENDPOINT_HOST',
  'BLOCKED_ENDPOINT_ADDRESS',
  'ENDPOINT_DNS_FAILED',
  'LAN_OPT_IN_REQUIRED',
  'INVALID_PROVIDER_RESPONSE',
  'REQUEST_CANCELLED'
]);

/**
 * First-class Local Ollama Native API Adapter (M4.2).
 *
 * Default endpoint: http://localhost:11434
 * Discovery: GET /api/tags
 * Generation: POST /api/chat (stream: false)
 * Optional auth header attached ONLY if an API key is configured and unlocked.
 * Redirects rejected (`redirect: 'error'`).
 */

function buildHeaders(apiKey, extra = {}) {
  const headers = {
    Accept: 'application/json',
    ...extra
  };
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export function createOllamaAdapter({
  providerId = 'ollama',
  displayName = 'Ollama (Local)',
  fetchImpl = null,
  dnsLookup = undefined
} = {}) {
  const resolveBaseUrl = (runtimeConfig = {}) => {
    const raw = runtimeConfig.baseUrl;
    if (!raw || !raw.trim()) {
      throw makeProviderError(400, 'INVALID_ENDPOINT_URL', `Base URL is not configured for "${providerId}".`);
    }
    return raw;
  };

  const getTransportFetch = (runtimeConfig = {}) => {
    if (fetchImpl) return fetchImpl;
    return createSafeFetch({
      endpointScope: 'local',
      allowLan: Boolean(runtimeConfig.allowLan),
      ...(dnsLookup ? { dnsLookup } : {})
    });
  };

  return {
    providerId,
    displayName,
    adapterType: 'ollama_native',
    category: 'local',
    protocol: 'ollama_native',
    endpointScope: 'local',
    fixedBaseUrl: null,
    requiresBaseUrl: true,
    apiKeyOptional: true,
    capabilities: Object.freeze({
      structuredJson: false,
      systemRole: true,
      temperature: true,
      maxOutputTokens: true,
      streaming: true,
      modelDiscovery: true
    }),
    seedModels: Object.freeze([]),

    async listModels({ apiKey = null, signal, runtimeConfig = {} }) {
      const url = buildOllamaTagsUrl(resolveBaseUrl(runtimeConfig), {
        endpointScope: 'local',
        allowLan: Boolean(runtimeConfig.allowLan)
      });
      const doFetch = getTransportFetch(runtimeConfig);

      let res;
      try {
        res = await doFetch(url, {
          method: 'GET',
          headers: buildHeaders(apiKey),
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (error?.code && PASSTHROUGH_ERROR_CODES.has(error.code)) {
          throw error;
        }
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', `${displayName} model discovery was cancelled or timed out.`);
        }
        throw makeProviderError(503, 'ENDPOINT_UNREACHABLE', `Could not reach ${displayName} at the configured endpoint.`, { retryable: true });
      }

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        await res.body?.cancel?.().catch(() => {});
        throw makeProviderError(res.status, 'DISCOVERY_UNSUPPORTED', `${displayName} endpoint does not expose GET /api/tags.`);
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, providerId, res.headers?.get?.('retry-after'));
      }

      const raw = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES * 2, signal);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} /api/tags response was not valid JSON.`);
      }
      if (!parsed || !Array.isArray(parsed.models)) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} /api/tags response must contain a "models" array.`);
      }

      return parsed.models
        .filter((m) => m && typeof m === 'object' && isValidModelId(m.name || m.model))
        .map((m) => {
          const id = m.name || m.model;
          return {
            id,
            displayName: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id,
            source: 'live'
          };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async generate({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey = null, signal, runtimeConfig = {} }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', `Invalid ${displayName} model ID.`);
      }
      const url = buildOllamaChatUrl(resolveBaseUrl(runtimeConfig), {
        endpointScope: 'local',
        allowLan: Boolean(runtimeConfig.allowLan)
      });
      const doFetch = getTransportFetch(runtimeConfig);
      const startedAt = Date.now();

      const body = JSON.stringify({
        model: modelId,
        stream: false,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        options: {
          temperature,
          num_predict: maxOutputTokens
        }
      });

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: buildHeaders(apiKey, { 'Content-Type': 'application/json' }),
          body,
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (error?.code && PASSTHROUGH_ERROR_CODES.has(error.code)) {
          throw error;
        }
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', `${displayName} request was cancelled or timed out.`);
        }
        throw makeProviderError(503, 'ENDPOINT_UNREACHABLE', `Could not reach ${displayName} at the configured endpoint.`, { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, providerId, res.headers?.get?.('retry-after'));
      }

      const rawBody = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES, signal);
      let data;
      try {
        data = JSON.parse(rawBody);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} returned malformed JSON envelope.`);
      }

      const text = typeof data?.message?.content === 'string' ? data.message.content : null;
      if (text === null) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response contained no message content.`);
      }

      const inputTokens = Number.isInteger(data?.prompt_eval_count) ? data.prompt_eval_count : 0;
      const outputTokens = Number.isInteger(data?.eval_count) ? data.eval_count : 0;
      const doneReason = String(data?.done_reason || (data?.done ? 'stop' : 'unknown')).toLowerCase();

      return {
        requestId,
        providerId,
        modelId,
        rawText: text,
        finishReason: doneReason,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens
        },
        latencyMs: Date.now() - startedAt,
        generatedAt: new Date().toISOString()
      };
    },

    async generateStream({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey = null, signal, runtimeConfig = {}, onTextDelta, onUsage }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', `Invalid ${displayName} model ID.`);
      }
      const url = buildOllamaChatUrl(resolveBaseUrl(runtimeConfig), {
        endpointScope: 'local',
        allowLan: Boolean(runtimeConfig.allowLan)
      });
      const doFetch = getTransportFetch(runtimeConfig);
      const startedAt = Date.now();

      const body = JSON.stringify({
        model: modelId,
        stream: true,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        options: {
          temperature,
          num_predict: maxOutputTokens
        }
      });

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: buildHeaders(apiKey, { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }),
          body,
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (error?.code && PASSTHROUGH_ERROR_CODES.has(error.code)) {
          throw error;
        }
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', `${displayName} request was cancelled or timed out.`);
        }
        throw makeProviderError(503, 'ENDPOINT_UNREACHABLE', `Could not reach ${displayName} at the configured endpoint.`, { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, providerId, res.headers?.get?.('retry-after'));
      }

      const streamed = await consumeOllamaNdjsonStream(res, {
        displayName,
        signal,
        onTextDelta,
        onUsage,
        maxBytes: MAX_RESPONSE_BYTES
      });

      return {
        requestId,
        providerId,
        modelId,
        rawText: streamed.rawText,
        finishReason: streamed.finishReason,
        usage: streamed.usage,
        latencyMs: Date.now() - startedAt,
        generatedAt: new Date().toISOString()
      };
    },

    async healthCheck({ apiKey = null, modelId, signal, runtimeConfig = {} }) {
      const startedAt = Date.now();
      try {
        const models = await this.listModels({ apiKey, signal, runtimeConfig });
        const modelFound = !modelId || models.length === 0 || models.some((m) => m.id === modelId);
        return {
          ok: modelFound,
          status: modelFound ? 'ready' : 'model_unavailable',
          latencyMs: Date.now() - startedAt,
          modelCount: models.length,
          errorCode: modelFound ? null : 'MODEL_UNSUPPORTED'
        };
      } catch (error) {
        return {
          ok: false,
          status:
            error.code === 'ENDPOINT_UNREACHABLE'
              ? 'unreachable'
              : error.code === 'INVALID_ENDPOINT_URL' || error.code === 'BLOCKED_ENDPOINT_HOST' || error.code === 'BLOCKED_ENDPOINT_ADDRESS' || error.code === 'ENDPOINT_DNS_FAILED' || error.code === 'LAN_OPT_IN_REQUIRED'
                ? 'invalid_endpoint'
                : error.code === 'INVALID_CREDENTIAL'
                  ? 'invalid_credential'
                  : 'unavailable',
          latencyMs: Date.now() - startedAt,
          errorCode: error.code || 'PROVIDER_UNAVAILABLE'
        };
      }
    }
  };
}
