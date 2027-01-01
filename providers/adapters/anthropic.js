import {
  MAX_RESPONSE_BYTES,
  isValidModelId,
  makeProviderError,
  normalizeHttpError,
  readBoundedUtf8Stream
} from '../contract.js';

/**
 * Native Anthropic Messages API Adapter (M4.1).
 * Fixed origin only: https://api.anthropic.com
 * Contract: POST /v1/messages with `x-api-key` + `anthropic-version` headers.
 * Redirects rejected (`redirect: 'error'`).
 */

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models';
const ANTHROPIC_VERSION = '2023-06-01';

export const ANTHROPIC_SEED_MODELS = Object.freeze([
  { id: 'claude-3-5-sonnet-20241022', displayName: 'Claude 3.5 Sonnet', source: 'seed' },
  { id: 'claude-3-5-haiku-20241022', displayName: 'Claude 3.5 Haiku', source: 'seed' },
  { id: 'claude-3-7-sonnet-20250219', displayName: 'Claude 3.7 Sonnet', source: 'seed' }
]);

export function createAnthropicAdapter({ fetchImpl = globalThis.fetch } = {}) {
  return {
    providerId: 'anthropic',
    displayName: 'Anthropic',
    adapterType: 'anthropic_native',
    requiresBaseUrl: false,
    capabilities: Object.freeze({
      structuredJson: false,
      systemRole: true,
      temperature: true,
      maxOutputTokens: true,
      streaming: false,
      modelDiscovery: true
    }),
    seedModels: ANTHROPIC_SEED_MODELS,

    async listModels({ apiKey, signal }) {
      const res = await fetchImpl(ANTHROPIC_MODELS_URL, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          Accept: 'application/json'
        },
        redirect: 'error',
        signal
      });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, 'anthropic', res.headers?.get?.('retry-after'));
      }
      const raw = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES, signal);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Anthropic model listing was not valid JSON.');
      }
      const list = Array.isArray(parsed?.data) ? parsed.data : [];
      return list
        .filter((m) => m && isValidModelId(m.id))
        .map((m) => ({
          id: m.id,
          displayName: m.display_name || m.id,
          source: 'live'
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async generate({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', 'Invalid Anthropic model ID.');
      }
      const startedAt = Date.now();
      const body = JSON.stringify({
        model: modelId,
        max_tokens: maxOutputTokens,
        temperature: Math.min(1, Math.max(0, temperature)), // Anthropic caps temperature at 1.0
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }]
      });

      let res;
      try {
        res = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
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
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Anthropic request was cancelled or timed out.');
        }
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Failed to reach Anthropic API.', { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, 'anthropic', res.headers?.get?.('retry-after'));
      }

      const rawBody = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES, signal);
      let data;
      try {
        data = JSON.parse(rawBody);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Anthropic returned malformed JSON envelope.');
      }

      const stopReason = String(data?.stop_reason || 'unknown').toLowerCase();
      if (stopReason === 'refusal') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Anthropic refused to complete the request.');
      }
      if (stopReason === 'max_tokens') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Anthropic response was truncated due to max_tokens limit.');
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
        providerId: 'anthropic',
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

    async healthCheck({ apiKey, modelId, signal }) {
      const startedAt = Date.now();
      try {
        const models = await this.listModels({ apiKey, signal });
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
            error.code === 'INVALID_CREDENTIAL'
              ? 'invalid_credential'
              : error.code === 'PROVIDER_RATE_LIMITED'
                ? 'rate_limited'
                : 'unavailable',
          latencyMs: Date.now() - startedAt,
          errorCode: error.code || 'PROVIDER_UNAVAILABLE'
        };
      }
    }
  };
}
