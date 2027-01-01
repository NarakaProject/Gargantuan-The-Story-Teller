import { MAX_RESPONSE_BYTES, makeProviderError } from './contract.js';

/**
 * Pure bounded UTF-8 streaming transport parsers for SSE and NDJSON (M6.0).
 * Zero runtime dependencies.
 *
 * Enforces:
 * - Decompressed byte cap (`maxBytes`, default 256 KiB)
 * - Fatal streaming UTF-8 decoding (multi-byte code points split across chunks decode safely)
 * - AbortSignal cancellation with reader cleanup
 * - Strict separation between complete stream end vs unexpected EOF
 */

async function* iterateBoundedUtf8Chunks(response, maxBytes = MAX_RESPONSE_BYTES, signal = null) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider streaming response exceeds maximum allowed size.');
    }
    if (text.length > 0) yield text;
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let totalBytes = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider stream was cancelled.');
      }
      let step;
      try {
        step = await reader.read();
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeProviderError(499, 'REQUEST_CANCELLED', 'Provider stream was cancelled.');
        }
        throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Provider stream connection failed.', { retryable: true });
      }
      if (step.done) break;
      const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider streaming response exceeds maximum allowed size.');
      }
      let decoded;
      try {
        decoded = decoder.decode(chunk, { stream: true });
      } catch {
        await reader.cancel().catch(() => {});
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider stream contained invalid UTF-8.');
      }
      if (decoded.length > 0) yield decoded;
    }

    let tail;
    try {
      tail = decoder.decode();
    } catch {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider stream ended with incomplete UTF-8 sequence.');
    }
    if (tail.length > 0) yield tail;
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * Yield framed Server-Sent Events `{ event, data }` from a fetch Response.
 * Properly handles CRLF/LF/CR, multi-line `data:`, comments (`:`), and trailing event without final blank line.
 */
export async function* readSseEvents(response, { maxBytes = MAX_RESPONSE_BYTES, signal = null } = {}) {
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      eventName = 'message';
      return null;
    }
    const evt = { event: eventName, data: dataLines.join('\n') };
    eventName = 'message';
    dataLines = [];
    return evt;
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      return flushEvent();
    }
    if (line.startsWith(':')) return null; // SSE comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      eventName = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
    return null;
  };

  for await (const textChunk of iterateBoundedUtf8Chunks(response, maxBytes, signal)) {
    buffer += textChunk;
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      const evt = processLine(line);
      if (evt) yield evt;
    }
  }

  if (buffer.length > 0) {
    const evt = processLine(buffer);
    if (evt) yield evt;
  }
  const trailing = flushEvent();
  if (trailing) yield trailing;
}

/**
 * Yield parsed newline-delimited JSON objects from a fetch Response (Ollama NDJSON).
 */
export async function* readNdjsonObjects(response, { maxBytes = MAX_RESPONSE_BYTES, signal = null, providerName = 'Provider' } = {}) {
  let buffer = '';

  const parseLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${providerName} stream yielded a non-object JSON line.`);
      }
      return obj;
    } catch (err) {
      if (err?.code === 'INVALID_PROVIDER_RESPONSE') throw err;
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${providerName} stream yielded malformed JSON.`);
    }
  };

  for await (const textChunk of iterateBoundedUtf8Chunks(response, maxBytes, signal)) {
    buffer += textChunk;
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      const obj = parseLine(line);
      if (obj) yield obj;
    }
  }

  if (buffer.trim().length > 0) {
    const obj = parseLine(buffer);
    if (obj) yield obj;
  }
}

/**
 * Parse OpenAI-compatible SSE stream (Groq, OpenAI, OpenRouter, custom & local OpenAI-compatible).
 */
export async function consumeOpenAiSseStream(response, { providerId, displayName, signal, onTextDelta, onUsage, maxBytes = MAX_RESPONSE_BYTES }) {
  let rawText = '';
  let finishReason = 'unknown';
  let sawDone = false;
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  for await (const evt of readSseEvents(response, { maxBytes, signal })) {
    const payload = evt.data.trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      sawDone = true;
      break;
    }

    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} stream yielded malformed SSE JSON.`);
    }

    if (data?.error) {
      const code = Number(data.error?.code) === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNAVAILABLE';
      throw makeProviderError(code === 'PROVIDER_RATE_LIMITED' ? 429 : 502, code, `${displayName} stream reported an upstream error.`);
    }

    const usageObj = data?.usage || data?.x_groq?.usage;
    if (usageObj && typeof usageObj === 'object') {
      usage = {
        inputTokens: Number.isInteger(usageObj.prompt_tokens) ? usageObj.prompt_tokens : usage.inputTokens,
        outputTokens: Number.isInteger(usageObj.completion_tokens) ? usageObj.completion_tokens : usage.outputTokens,
        totalTokens: Number.isInteger(usageObj.total_tokens) ? usageObj.total_tokens : usage.totalTokens
      };
      onUsage?.(usage);
    }

    const choice = data?.choices?.[0];
    if (!choice) continue;

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      const fin = choice.finish_reason.toLowerCase();
      finishReason = fin;
      if (fin === 'content_filter') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} refused completion (content filter).`);
      }
      if (fin === 'length') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response was truncated due to output token limit.`);
      }
    }

    const deltaText = typeof choice?.delta?.content === 'string' ? choice.delta.content : '';
    if (deltaText.length > 0) {
      rawText += deltaText;
      onTextDelta?.(deltaText);
    }
  }

  if (!sawDone && finishReason === 'unknown') {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} stream ended unexpectedly before completion.`);
  }

  return { rawText, finishReason: finishReason === 'unknown' ? 'stop' : finishReason, usage, providerId };
}

/**
 * Parse Anthropic Messages API SSE stream (`anthropic` and `anthropic_compatible`).
 */
export async function consumeAnthropicSseStream(response, { providerId, displayName, signal, onTextDelta, onUsage, maxBytes = MAX_RESPONSE_BYTES }) {
  let rawText = '';
  let finishReason = 'unknown';
  let sawStop = false;
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  for await (const evt of readSseEvents(response, { maxBytes, signal })) {
    const payload = evt.data.trim();
    if (!payload) continue;

    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} stream yielded malformed SSE JSON.`);
    }

    const eventType = evt.event !== 'message' ? evt.event : (data?.type || '');
    if (eventType === 'error' || data?.type === 'error') {
      const errType = String(data?.error?.type || '').toLowerCase();
      if (errType.includes('rate_limit')) {
        throw makeProviderError(429, 'PROVIDER_RATE_LIMITED', `${displayName} rate limit reached during stream.`);
      }
      throw makeProviderError(502, 'PROVIDER_UNAVAILABLE', `${displayName} stream reported an upstream error.`);
    }
    if (eventType === 'message_start') {
      const inTok = data?.message?.usage?.input_tokens;
      if (Number.isInteger(inTok)) {
        usage = { inputTokens: inTok, outputTokens: usage.outputTokens, totalTokens: inTok + usage.outputTokens };
        onUsage?.(usage);
      }
    } else if (eventType === 'content_block_delta') {
      if (data?.delta?.type === 'text_delta' && typeof data.delta.text === 'string' && data.delta.text.length > 0) {
        rawText += data.delta.text;
        onTextDelta?.(data.delta.text);
      }
    } else if (eventType === 'message_delta') {
      if (typeof data?.delta?.stop_reason === 'string' && data.delta.stop_reason) {
        const stopReason = data.delta.stop_reason.toLowerCase();
        finishReason = stopReason;
        if (stopReason === 'refusal') {
          throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} refused to complete the request.`);
        }
        if (stopReason === 'max_tokens') {
          throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response was truncated due to max_tokens limit.`);
        }
      }
      const outTok = data?.usage?.output_tokens;
      if (Number.isInteger(outTok)) {
        usage = { inputTokens: usage.inputTokens, outputTokens: outTok, totalTokens: usage.inputTokens + outTok };
        onUsage?.(usage);
      }
    } else if (eventType === 'message_stop') {
      sawStop = true;
      break;
    }
  }

  if (!sawStop) {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} stream ended unexpectedly before message_stop.`);
  }

  return { rawText, finishReason: finishReason === 'unknown' ? 'end_turn' : finishReason, usage, providerId };
}

/**
 * Parse Google Gemini SSE stream (`:streamGenerateContent?alt=sse`).
 */
export async function consumeGeminiSseStream(response, { signal, onTextDelta, onUsage, maxBytes = MAX_RESPONSE_BYTES }) {
  let rawText = '';
  let finishReason = 'unknown';
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  for await (const evt of readSseEvents(response, { maxBytes, signal })) {
    const payload = evt.data.trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      if (finishReason === 'unknown') finishReason = 'stop';
      break;
    }

    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini stream yielded malformed SSE JSON.');
    }

    if (data?.error) {
      const status = Number(data.error?.code) === 429 ? 429 : 502;
      throw makeProviderError(
        status,
        status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNAVAILABLE',
        'Gemini stream reported an upstream error.'
      );
    }

    const blockReason = data?.promptFeedback?.blockReason;
    if (blockReason) {
      throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `Gemini blocked the prompt (${blockReason}).`);
    }

    if (data?.usageMetadata) {
      const u = data.usageMetadata;
      usage = {
        inputTokens: Number.isInteger(u.promptTokenCount) ? u.promptTokenCount : usage.inputTokens,
        outputTokens: Number.isInteger(u.candidatesTokenCount) ? u.candidatesTokenCount : usage.outputTokens,
        totalTokens: Number.isInteger(u.totalTokenCount) ? u.totalTokenCount : usage.totalTokens
      };
      onUsage?.(usage);
    }

    const candidate = data?.candidates?.[0];
    if (!candidate) continue;

    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const chunkText = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
    if (chunkText.length > 0) {
      rawText += chunkText;
      onTextDelta?.(chunkText);
    }

    if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
      const fin = candidate.finishReason.toUpperCase();
      finishReason = fin.toLowerCase();
      if (fin === 'SAFETY' || fin === 'RECITATION' || fin === 'PROHIBITED_CONTENT') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `Gemini refused completion (${fin}).`);
      }
      if (fin === 'MAX_TOKENS') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini response was truncated due to output token limit.');
      }
    }
  }

  if (finishReason === 'unknown') {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Gemini stream ended unexpectedly before finishReason.');
  }

  return { rawText, finishReason, usage, providerId: 'gemini' };
}

/**
 * Parse native Ollama NDJSON stream (`POST /api/chat` with `stream: true`).
 */
export async function consumeOllamaNdjsonStream(response, { displayName, signal, onTextDelta, onUsage, maxBytes = MAX_RESPONSE_BYTES }) {
  let rawText = '';
  let finishReason = 'unknown';
  let sawDone = false;
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  for await (const data of readNdjsonObjects(response, { maxBytes, signal, providerName: displayName })) {
    if (data?.error) {
      throw makeProviderError(502, 'PROVIDER_UNAVAILABLE', `${displayName} stream reported an upstream error.`);
    }
    const piece = typeof data?.message?.content === 'string' ? data.message.content : '';
    if (piece.length > 0) {
      rawText += piece;
      onTextDelta?.(piece);
    }
    if (data.done === true) {
      sawDone = true;
      finishReason = String(data.done_reason || 'stop').toLowerCase();
      if (finishReason === 'length') {
        throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} response was truncated due to output token limit.`);
      }
      const inTok = Number.isInteger(data.prompt_eval_count) ? data.prompt_eval_count : 0;
      const outTok = Number.isInteger(data.eval_count) ? data.eval_count : 0;
      usage = { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok };
      onUsage?.(usage);
      break;
    }
  }

  if (!sawDone) {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', `${displayName} stream ended unexpectedly before done:true.`);
  }

  return { rawText, finishReason, usage, providerId: 'ollama' };
}
