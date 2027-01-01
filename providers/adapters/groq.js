import {
  MAX_RESPONSE_BYTES,
  isValidModelId,
  makeProviderError,
  normalizeHttpError,
  readBoundedUtf8Stream
} from '../contract.js';
import { consumeOpenAiSseStream } from '../stream-parsers.js';

/**
 * Official Groq REST Adapter (OpenAI-compatible endpoint).
 * Fixed origin only: https://api.groq.com
 * Auth strictly via Authorization header; redirects rejected (`redirect: "error"`).
 */

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

export const GROQ_SEED_MODELS = Object.freeze([
  { id: 'llama-3.3-70b-versatile', displayName: 'Llama 3.3 70B Versatile', source: 'seed' },
  { id: 'llama-3.1-8b-instant', displayName: 'Llama 3.1 8B Instant', source: 'seed' },
  { id: 'mixtral-8x7b-32768', displayName: 'Mixtral 8x7B', source: 'seed' }
]);

export function createGroqAdapter({ fetchImpl = globalThis.fetch } = {}) {
  return {
    providerId: 'groq',
    displayName: 'Groq',
    adapterType: 'groq_native',
    category: 'official',
    protocol: 'groq_native',
    endpointScope: 'official',
    requiresBaseUrl: false,
    apiKeyOptional: false,
    capabilities: Object.freeze({
      structuredJson: true,
      systemRole: true,
      temperature: true,
      maxOutputTokens: true,
      streaming: true,
      modelDiscovery: true
    }),
    seedModels: GROQ_SEED_MODELS,

    async listModels({ apiKey, signal }) {
      const res = await fetchImpl(GROQ_MODELS_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json'
        },
        redirect: 'error',
        signal
      });
      if (!res.ok) throw normalizeHttpError(res.status, 'groq', res.headers?.get?.('retry-after'));
      const raw = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES, signal);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Groq model listing was not valid JSON.');
      }
      const list = Array.isArray(parsed?.data) ? parsed.data : [];
      return list
        .filter((m) => m && isValidModelId(m.id))
        .map((m) => ({
          id: m.id,
          displayName: m.id,
          contextWindow: Number.isInteger(m.context_window) ? m.context_window : null,
          source: 'live'
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async generate({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', 'Invalid Groq model ID.');
      }
      const startedAt = Date.now();
      const body = JSON.stringify({
        model: modelId,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        temperature,
        max_tokens: maxOutputTokens,
        response_format: { type: 'json_object' }
      });

      let res;
      try {
        res = await fetchImpl(GROQ_CHAT_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body,
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Groq request was cancelled or timed out.');
        }
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Failed to reach Groq API.', { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, 'groq', res.headers?.get?.('retry-after'));
      }

      const rawBody = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES, signal);
      let data;
      try {
        data = JSON.parse(rawBody);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Groq returned malformed JSON envelope.');
      }

      const choice = data?.choices?.[0];
      if (!choice || !choice.message) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Groq response contained no completion choice.');
      }

      const finishRaw = String(choice.finish_reason || 'unknown').toLowerCase();
      if (finishRaw === 'content_filter') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Groq refused to complete the request (content filter).');
      }
      if (finishRaw === 'length') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Groq response was truncated due to output token limit.');
      }

      const text = typeof choice.message.content === 'string' ? choice.message.content : '';
      return {
        requestId,
        providerId: 'groq',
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

    async generateStream({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal, onTextDelta, onUsage }) {
      if (!isValidModelId(modelId)) {
        throw makeProviderError(400, 'MODEL_UNSUPPORTED', 'Invalid Groq model ID.');
      }
      const startedAt = Date.now();
      const body = JSON.stringify({
        model: modelId,
        stream: true,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        temperature,
        max_tokens: maxOutputTokens,
        response_format: { type: 'json_object' }
      });

      let res;
      try {
        res = await fetchImpl(GROQ_CHAT_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream'
          },
          body,
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Groq request was cancelled or timed out.');
        }
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Failed to reach Groq API.', { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, 'groq', res.headers?.get?.('retry-after'));
      }

      const streamed = await consumeOpenAiSseStream(res, {
        providerId: 'groq',
        displayName: 'Groq',
        signal,
        onTextDelta,
        onUsage,
        maxBytes: MAX_RESPONSE_BYTES
      });

      return {
        requestId,
        providerId: 'groq',
        modelId,
        rawText: streamed.rawText,
        finishReason: streamed.finishReason,
        usage: streamed.usage,
        latencyMs: Date.now() - startedAt,
        generatedAt: new Date().toISOString()
      };
    },

    async healthCheck({ apiKey, modelId, signal }) {
      const startedAt = Date.now();
      try {
        const models = await this.listModels({ apiKey, signal });
        const modelFound = modelId ? models.some((m) => m.id === modelId) : true;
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
          status: error.code === 'INVALID_CREDENTIAL' ? 'invalid_credential' : error.code === 'PROVIDER_RATE_LIMITED' ? 'rate_limited' : 'unavailable',
          latencyMs: Date.now() - startedAt,
          errorCode: error.code || 'PROVIDER_UNAVAILABLE'
        };
      }
    }
  };
}
