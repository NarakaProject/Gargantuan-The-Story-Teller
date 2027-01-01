import {
  MAX_RESPONSE_BYTES,
  isValidModelId,
  makeProviderError,
  normalizeHttpError,
  readBoundedUtf8Stream
} from '../contract.js';
import { buildAnthropicMessagesUrl, buildAnthropicModelsUrl } from '../endpoint-validator.js';
import { createSafeFetch } from '../safe-http.js';
import { consumeAnthropicSseStream } from '../stream-parsers.js';

/**
 * Native Anthropic Messages API Adapter (M4.1 + M4.2 + M4.2.1).
 *
 * Powers:
 * - `anthropic` official preset (fixed origin: https://api.anthropic.com)
 * - `anthropic_compatible` custom HTTPS Messages-API gateway (DNS-pinned, SSRF-guarded, no /v1/v1 duplication)
 *
 * Contract: POST /v1/messages with `x-api-key` + `anthropic-version: 2023-06-01` headers.
 * Redirects rejected (`redirect: 'error'`).
 */

const OFFICIAL_ANTHROPIC_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const PASSTHROUGH_ERROR_CODES = new Set([
  'INVALID_ENDPOINT_URL',
  'BLOCKED_ENDPOINT_HOST',
  'BLOCKED_ENDPOINT_ADDRESS',
  'ENDPOINT_DNS_FAILED',
  'LAN_OPT_IN_REQUIRED',
  'INVALID_PROVIDER_RESPONSE',
  'REQUEST_CANCELLED'
]);

export const ANTHROPIC_SEED_MODELS = Object.freeze([
  { id: 'claude-3-5-sonnet-20241022', displayName: 'Claude 3.5 Sonnet', source: 'seed' },
  { id: 'claude-3-5-haiku-20241022', displayName: 'Claude 3.5 Haiku', source: 'seed' },
  { id: 'claude-3-7-sonnet-20250219', displayName: 'Claude 3.7 Sonnet', source: 'seed' }
]);

export function createAnthropicAdapter({
  providerId = 'anthropic',
  displayName = 'Anthropic',
  fixedBaseUrl = OFFICIAL_ANTHROPIC_BASE,
  endpointScope = 'official',
  seedModels = fixedBaseUrl === OFFICIAL_ANTHROPIC_BASE ? ANTHROPIC_SEED_MODELS : [],
  fetchImpl = null,
  dnsLookup = undefined
} = {}) {
  const resolveBaseUrl = (runtimeConfig = {}) => {
    if (fixedBaseUrl) return fixedBaseUrl;
    const raw = runtimeConfig.baseUrl;
    if (!raw || !raw.trim()) {
      throw makeProviderError(400, 'INVALID_ENDPOINT_URL', `Base URL is not configured for "${providerId}".`);
    }
    return raw;
  };

  const urlOptions = (runtimeConfig = {}) => ({
    endpointScope: endpointScope === 'official' ? 'public_custom' : endpointScope,
    allowLan: Boolean(runtimeConfig.allowLan)
  });

  const getTransportFetch = (runtimeConfig = {}) => {
    if (fetchImpl) return fetchImpl;
    if (endpointScope !== 'official') {
      return createSafeFetch({
        ...urlOptions(runtimeConfig),
        ...(dnsLookup ? { dnsLookup } : {})
      });
    }
    return globalThis.fetch;
  };

  return {
    providerId,
    displayName,
    adapterType: 'anthropic_messages',
    category: endpointScope === 'local' ? 'local' : fixedBaseUrl === null ? 'custom' : 'official',
    protocol: 'anthropic_messages',
    endpointScope,
    fixedBaseUrl,
    requiresBaseUrl: fixedBaseUrl === null,
    apiKeyOptional: false,
    capabilities: Object.freeze({
      structuredJson: false,
      systemRole: true,
      temperature: true,
      maxOutputTokens: true,
      streaming: true,
      modelDiscovery: true
    }),
    seedModels: Object.freeze([...seedModels]),

    async listModels({ apiKey, signal, runtimeConfig = {} }) {
      const url = fixedBaseUrl
        ? `${fixedBaseUrl}/v1/models`
        : buildAnthropicModelsUrl(resolveBaseUrl(runtimeConfig), urlOptions(runtimeConfig));
      const doFetch = getTransportFetch(runtimeConfig);

      let res;
      try {
        res = await doFetch(url, {
          method: 'GET',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            Accept: 'application/json'
          },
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
        throw makeProviderError(503, 'ENDPOINT_UNREACHABLE', `Failed to reach ${displayName} endpoint.`, { retryable: true });
      }

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        await res.body?.cancel?.().catch(() => {});
        throw makeProviderError(
          res.status,
          'DISCOVERY_UNSUPPORTED',
          `${displayName} endpoint does not advertise GET /v1/models. Enter a model ID manually.`
        );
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
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} model listing was not valid JSON.`);
      }
      const list = Array.isArray(parsed?.data) ? parsed.data : [];
      return list
        .filter((m) => m && isValidModelId(m.id))
        .map((m) => ({
          id: m.id,
          displayName: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : m.id,
          source: 'live'
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async generate({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal, runtimeConfig = {} }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', `Invalid ${displayName} model ID.`);
      }
      const url = fixedBaseUrl
        ? `${fixedBaseUrl}/v1/messages`
        : buildAnthropicMessagesUrl(resolveBaseUrl(runtimeConfig), urlOptions(runtimeConfig));
      const doFetch = getTransportFetch(runtimeConfig);
      const startedAt = Date.now();
      const body = JSON.stringify({
        model: modelId,
        max_tokens: maxOutputTokens,
        temperature: Math.min(1, Math.max(0, temperature)), // Anthropic Messages API caps temperature at 1.0
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }]
      });

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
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
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', `Failed to reach ${displayName} API.`, { retryable: true });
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

      const stopReason = String(data?.stop_reason || 'unknown').toLowerCase();
      if (stopReason === 'refusal') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} refused to complete the request.`);
      }
      if (stopReason === 'max_tokens') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response was truncated due to max_tokens limit.`);
      }

      const blocks = Array.isArray(data?.content) ? data.content : [];
      const text = blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');

      const inputTokens = Number.isInteger(data?.usage?.input_tokens) ? data.usage.input_tokens : 0;
      const outputTokens = Number.isInteger(data?.usage?.output_tokens) ? data.usage.output_tokens : 0;

      return {
        requestId,
        providerId,
        modelId,
        rawText: text,
        finishReason: stopReason,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens
        },
        latencyMs: Date.now() - startedAt,
        generatedAt: new Date().toISOString()
      };
    },

    async generateStream({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal, runtimeConfig = {}, onTextDelta, onUsage }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', `Invalid ${displayName} model ID.`);
      }
      const url = fixedBaseUrl
        ? `${fixedBaseUrl}/v1/messages`
        : buildAnthropicMessagesUrl(resolveBaseUrl(runtimeConfig), urlOptions(runtimeConfig));
      const doFetch = getTransportFetch(runtimeConfig);
      const startedAt = Date.now();
      const body = JSON.stringify({
        model: modelId,
        stream: true,
        max_tokens: maxOutputTokens,
        temperature: Math.min(1, Math.max(0, temperature)),
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }]
      });

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream'
          },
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
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', `Failed to reach ${displayName} API.`, { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, providerId, res.headers?.get?.('retry-after'));
      }

      const streamed = await consumeAnthropicSseStream(res, {
        providerId,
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

    async healthCheck({ apiKey, modelId, signal, runtimeConfig = {} }) {
      const startedAt = Date.now();
      try {
        const models = await this.listModels({ apiKey, signal, runtimeConfig });
        const modelFound = !modelId || models.length === 0 || models.some((m) => m.id === modelId);
        return {
          ok: modelFound,
          verified: modelFound,
          status: modelFound ? 'ready' : 'model_unavailable',
          endpointReachable: true,
          authVerified: true,
          discoverySupported: true,
          modelAvailable: modelFound,
          generationVerified: false,
          latencyMs: Date.now() - startedAt,
          modelCount: models.length,
          errorCode: modelFound ? null : 'MODEL_UNSUPPORTED'
        };
      } catch (error) {
        const code = error.code || 'PROVIDER_UNAVAILABLE';
        const latencyMs = Date.now() - startedAt;

        if (code === 'DISCOVERY_UNSUPPORTED') {
          // Honest semantics: endpoint answered (404/405/501), so do NOT report a definitive
          // connectivity failure — and do NOT claim auth/generation are verified without probing.
          return {
            ok: false,
            verified: false,
            status: 'discovery_unsupported',
            endpointReachable: true,
            authVerified: false,
            discoverySupported: false,
            modelAvailable: null,
            generationVerified: false,
            latencyMs,
            errorCode: 'DISCOVERY_UNSUPPORTED'
          };
        }

        if (code === 'INVALID_CREDENTIAL') {
          return {
            ok: false,
            verified: false,
            status: 'auth_failed',
            endpointReachable: true,
            authVerified: false,
            discoverySupported: null,
            modelAvailable: null,
            generationVerified: false,
            latencyMs,
            errorCode: code
          };
        }

        if (code === 'PROVIDER_RATE_LIMITED') {
          return {
            ok: false,
            verified: false,
            status: 'rate_limited',
            endpointReachable: true,
            authVerified: null,
            discoverySupported: null,
            modelAvailable: null,
            generationVerified: false,
            latencyMs,
            errorCode: code
          };
        }

        if (code === 'ENDPOINT_UNREACHABLE' || code === 'PROVIDER_UNAVAILABLE') {
          return {
            ok: false,
            verified: false,
            status: 'unreachable',
            endpointReachable: false,
            authVerified: false,
            discoverySupported: null,
            modelAvailable: null,
            generationVerified: false,
            latencyMs,
            errorCode: code
          };
        }

        if (
          code === 'INVALID_ENDPOINT_URL' ||
          code === 'BLOCKED_ENDPOINT_HOST' ||
          code === 'BLOCKED_ENDPOINT_ADDRESS' ||
          code === 'ENDPOINT_DNS_FAILED' ||
          code === 'LAN_OPT_IN_REQUIRED'
        ) {
          return {
            ok: false,
            verified: false,
            status: 'invalid_endpoint',
            endpointReachable: false,
            authVerified: false,
            discoverySupported: null,
            modelAvailable: null,
            generationVerified: false,
            latencyMs,
            errorCode: code
          };
        }

        return {
          ok: false,
          verified: false,
          status: 'unavailable',
          endpointReachable: null,
          authVerified: false,
          discoverySupported: null,
          modelAvailable: null,
          generationVerified: false,
          latencyMs,
          errorCode: code
        };
      }
    }
  };
}
