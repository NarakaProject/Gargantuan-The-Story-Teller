import {
  MAX_RESPONSE_BYTES,
  isValidModelId,
  makeProviderError,
  normalizeHttpError,
  readBoundedUtf8Stream
} from '../contract.js';
import { buildChatCompletionsUrl, buildModelsUrl } from '../endpoint-validator.js';
import { createSafeFetch } from '../safe-http.js';
import { consumeOpenAiSseStream } from '../stream-parsers.js';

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
 * Generic OpenAI-compatible Chat Completions Adapter (M4.1).
 *
 * Powers:
 * - `openai` preset (https://api.openai.com/v1)
 * - `openrouter` preset (https://openrouter.ai/api/v1, optional HTTP-Referer & X-Title)
 * - `openai_compatible` custom HTTPS endpoint (SSRF-guarded, no /v1/v1 duplication)
 *
 * Revalidates baseUrl at request time and disables redirects (`redirect: 'error'`).
 */

function buildAuthHeaders(apiKey, extra = {}) {
  const headers = {
    Accept: 'application/json'
  };
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  if (extra.httpReferer && typeof extra.httpReferer === 'string' && extra.httpReferer.trim()) {
    const ref = extra.httpReferer.trim();
    if (/^https?:\/\//i.test(ref) && ref.length <= 256) {
      headers['HTTP-Referer'] = ref;
    }
  }
  if (extra.xTitle && typeof extra.xTitle === 'string' && extra.xTitle.trim()) {
    headers['X-Title'] = extra.xTitle.trim().slice(0, 100);
  }
  return headers;
}

export function createOpenAiCompatibleAdapter({
  providerId = 'openai_compatible',
  displayName = 'OpenAI-Compatible',
  fixedBaseUrl = null,
  endpointScope = fixedBaseUrl ? 'official' : 'public_custom',
  apiKeyOptional = false,
  seedModels = [],
  supportsAttributionHeaders = false,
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
    adapterType: 'openai_compatible',
    category: endpointScope === 'local' ? 'local' : fixedBaseUrl === null ? 'custom' : 'official',
    protocol: 'openai_chat_completions',
    endpointScope,
    requiresBaseUrl: fixedBaseUrl === null,
    apiKeyOptional: Boolean(apiKeyOptional),
    supportsAttributionHeaders,
    fixedBaseUrl,
    capabilities: Object.freeze({
      structuredJson: false, // Conservative: don't assume every compatible endpoint supports response_format
      systemRole: true,
      temperature: true,
      maxOutputTokens: true,
      streaming: true,
      modelDiscovery: true
    }),
    seedModels: Object.freeze([...seedModels]),

    async listModels({ apiKey = null, signal, runtimeConfig = {} }) {
      const url = fixedBaseUrl
        ? `${fixedBaseUrl}/models`
        : buildModelsUrl(resolveBaseUrl(runtimeConfig), urlOptions(runtimeConfig));
      const doFetch = getTransportFetch(runtimeConfig);
      let res;
      try {
        res = await doFetch(url, {
          method: 'GET',
          headers: buildAuthHeaders(apiKey, supportsAttributionHeaders ? runtimeConfig : {}),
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
          displayName: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id,
          contextWindow: Number.isInteger(m.context_length || m.context_window) ? (m.context_length || m.context_window) : null,
          source: 'live'
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async generate({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey = null, signal, runtimeConfig = {} }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', `Invalid ${displayName} model ID.`);
      }
      const url = fixedBaseUrl
        ? `${fixedBaseUrl}/chat/completions`
        : buildChatCompletionsUrl(resolveBaseUrl(runtimeConfig), urlOptions(runtimeConfig));
      const doFetch = getTransportFetch(runtimeConfig);
      const startedAt = Date.now();

      const body = JSON.stringify({
        model: modelId,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        temperature,
        max_tokens: maxOutputTokens
      });

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: {
            ...buildAuthHeaders(apiKey, supportsAttributionHeaders ? runtimeConfig : {}),
            'Content-Type': 'application/json'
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
        throw makeProviderError(503, endpointScope === 'local' ? 'ENDPOINT_UNREACHABLE' : 'PROVIDER_UNAVAILABLE', `Failed to reach ${displayName} endpoint.`, { retryable: true });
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

      const choice = data?.choices?.[0];
      if (!choice || !choice.message) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response contained no completion choice.`);
      }

      const finishRaw = String(choice.finish_reason || 'unknown').toLowerCase();
      if (finishRaw === 'content_filter') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} refused completion (content filter).`);
      }
      if (finishRaw === 'length') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response was truncated due to output token limit.`);
      }

      const text = typeof choice.message.content === 'string' ? choice.message.content : '';
      return {
        requestId,
        providerId,
        modelId,
        rawText: text,
        finishReason: finishRaw,
        usage: {
          inputTokens: Number.isInteger(data?.usage?.prompt_tokens) ? data.usage.prompt_tokens : 0,
          outputTokens: Number.isInteger(data?.usage?.completion_tokens) ? data.usage.completion_tokens : 0,
          totalTokens: Number.isInteger(data?.usage?.total_tokens) ? data.usage.total_tokens : 0
        },
        latencyMs: Date.now() - startedAt,
        generatedAt: new Date().toISOString()
      };
    },

    async generateStream({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey = null, signal, runtimeConfig = {}, onTextDelta, onUsage }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', `Invalid ${displayName} model ID.`);
      }
      const url = fixedBaseUrl
        ? `${fixedBaseUrl}/chat/completions`
        : buildChatCompletionsUrl(resolveBaseUrl(runtimeConfig), urlOptions(runtimeConfig));
      const doFetch = getTransportFetch(runtimeConfig);
      const startedAt = Date.now();

      const body = JSON.stringify({
        model: modelId,
        stream: true,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        temperature,
        max_tokens: maxOutputTokens
      });

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: {
            ...buildAuthHeaders(apiKey, supportsAttributionHeaders ? runtimeConfig : {}),
            Accept: 'text/event-stream',
            'Content-Type': 'application/json'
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
        throw makeProviderError(503, endpointScope === 'local' ? 'ENDPOINT_UNREACHABLE' : 'PROVIDER_UNAVAILABLE', `Failed to reach ${displayName} endpoint.`, { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, providerId, res.headers?.get?.('retry-after'));
      }

      const streamed = await consumeOpenAiSseStream(res, {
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
            error.code === 'DISCOVERY_UNSUPPORTED'
              ? 'discovery_unsupported'
              : error.code === 'ENDPOINT_UNREACHABLE'
                ? 'unreachable'
                : error.code === 'INVALID_CREDENTIAL'
                  ? 'invalid_credential'
                  : error.code === 'PROVIDER_RATE_LIMITED'
                    ? 'rate_limited'
                    : error.code === 'INVALID_ENDPOINT_URL' || error.code === 'BLOCKED_ENDPOINT_HOST' || error.code === 'BLOCKED_ENDPOINT_ADDRESS' || error.code === 'ENDPOINT_DNS_FAILED' || error.code === 'LAN_OPT_IN_REQUIRED'
                      ? 'invalid_endpoint'
                      : 'unavailable',
          latencyMs: Date.now() - startedAt,
          errorCode: error.code || 'PROVIDER_UNAVAILABLE'
        };
      }
    }
  };
}
