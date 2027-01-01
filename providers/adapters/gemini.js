import {
  MAX_RESPONSE_BYTES,
  isValidModelId,
  makeProviderError,
  normalizeHttpError,
  readBoundedUtf8Stream
} from '../contract.js';
import { consumeGeminiSseStream } from '../stream-parsers.js';

/**
 * Official Google Gemini REST Adapter.
 * Fixed origin only: https://generativelanguage.googleapis.com
 * Auth strictly via `x-goog-api-key` header (NEVER `?key=` query string!).
 * Redirects rejected (`redirect: "error"`).
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_MODEL_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;

export const GEMINI_SEED_MODELS = Object.freeze([
  { id: 'gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', source: 'seed' },
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', source: 'seed' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', source: 'seed' }
]);

function normalizeGeminiModelId(modelId) {
  const clean = typeof modelId === 'string' ? modelId.replace(/^models\//, '') : '';
  if (!GEMINI_MODEL_SEGMENT_RE.test(clean)) {
    throw makeProviderError(400, 'MODEL_UNSUPPORTED', 'Invalid Gemini model ID.');
  }
  return clean;
}

export function createGeminiAdapter({ fetchImpl = globalThis.fetch } = {}) {
  return {
    providerId: 'gemini',
    displayName: 'Google Gemini',
    adapterType: 'gemini_native',
    category: 'official',
    protocol: 'gemini_native',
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
    seedModels: GEMINI_SEED_MODELS,

    async listModels({ apiKey, signal }) {
      const res = await fetchImpl(GEMINI_BASE, {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          Accept: 'application/json'
        },
        redirect: 'error',
        signal
      });
      if (!res.ok) throw normalizeHttpError(res.status, 'gemini', res.headers?.get?.('retry-after'));
      const raw = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES * 2, signal);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini model listing was not valid JSON.');
      }
      const list = Array.isArray(parsed?.models) ? parsed.models : [];
      return list
        .filter((m) => m && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => {
          const shortId = String(m.name || '').replace(/^models\//, '');
          return {
            id: shortId,
            displayName: m.displayName || shortId,
            contextWindow: Number.isInteger(m.inputTokenLimit) ? m.inputTokenLimit : null,
            maxOutputTokens: Number.isInteger(m.outputTokenLimit) ? m.outputTokenLimit : null,
            source: 'live'
          };
        })
        .filter((m) => isValidModelId(m.id))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async generate({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal }) {
      const safeModel = normalizeGeminiModelId(modelId);
      const endpoint = `${GEMINI_BASE}/${encodeURIComponent(safeModel)}:generateContent`;
      const startedAt = Date.now();

      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: prompt.system }] },
        contents: [{ role: 'user', parts: [{ text: prompt.user }] }],
        generationConfig: {
          temperature,
          maxOutputTokens,
          responseMimeType: 'application/json'
        }
      });

      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body,
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Gemini request was cancelled or timed out.');
        }
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Failed to reach Gemini API.', { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, 'gemini', res.headers?.get?.('retry-after'));
      }

      const rawBody = await readBoundedUtf8Stream(res, MAX_RESPONSE_BYTES, signal);
      let data;
      try {
        data = JSON.parse(rawBody);
      } catch {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini returned malformed JSON envelope.');
      }

      const blockReason = data?.promptFeedback?.blockReason;
      if (blockReason) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `Gemini blocked the prompt (${blockReason}).`);
      }

      const candidate = data?.candidates?.[0];
      if (!candidate) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini response contained no candidates.');
      }

      const finishRaw = String(candidate.finishReason || 'UNKNOWN').toUpperCase();
      if (finishRaw === 'SAFETY' || finishRaw === 'RECITATION' || finishRaw === 'PROHIBITED_CONTENT') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `Gemini refused completion (${finishRaw}).`);
      }
      if (finishRaw === 'MAX_TOKENS') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini response was truncated due to output token limit.');
      }

      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      const text = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
      const usageMeta = data?.usageMetadata || {};

      return {
        requestId,
        providerId: 'gemini',
        modelId: safeModel,
        rawText: text,
        finishReason: finishRaw.toLowerCase(),
        usage: {
          inputTokens: Number.isInteger(usageMeta.promptTokenCount) ? usageMeta.promptTokenCount : 0,
          outputTokens: Number.isInteger(usageMeta.candidatesTokenCount) ? usageMeta.candidatesTokenCount : 0,
          totalTokens: Number.isInteger(usageMeta.totalTokenCount) ? usageMeta.totalTokenCount : 0
        },
        latencyMs: Date.now() - startedAt,
        generatedAt: new Date().toISOString()
      };
    },

    async generateStream({ requestId, modelId, prompt, temperature = 0.7, maxOutputTokens = 1200, apiKey, signal, onTextDelta, onUsage }) {
      const safeModel = normalizeGeminiModelId(modelId);
      const endpoint = `${GEMINI_BASE}/${encodeURIComponent(safeModel)}:streamGenerateContent?alt=sse`;
      const startedAt = Date.now();

      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: prompt.system }] },
        contents: [{ role: 'user', parts: [{ text: prompt.user }] }],
        generationConfig: {
          temperature,
          maxOutputTokens,
          responseMimeType: 'application/json'
        }
      });

      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream'
          },
          body,
          redirect: 'error',
          signal
        });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Gemini request was cancelled or timed out.');
        }
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Failed to reach Gemini API.', { retryable: true });
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw normalizeHttpError(res.status, 'gemini', res.headers?.get?.('retry-after'));
      }

      const streamed = await consumeGeminiSseStream(res, {
        signal,
        onTextDelta,
        onUsage,
        maxBytes: MAX_RESPONSE_BYTES
      });

      return {
        requestId,
        providerId: 'gemini',
        modelId: safeModel,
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
        const safeModel = modelId ? normalizeGeminiModelId(modelId) : null;
        const modelFound = safeModel ? models.some((m) => m.id === safeModel) : true;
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
