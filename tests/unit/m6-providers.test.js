import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createAnthropicAdapter } from '../../providers/adapters/anthropic.js';
import { createGeminiAdapter } from '../../providers/adapters/gemini.js';
import { createGroqAdapter } from '../../providers/adapters/groq.js';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createOpenAiCompatibleAdapter } from '../../providers/adapters/openai-compatible.js';
import { ProviderConfigStore } from '../../providers/config-store.js';
import { ProviderOrchestrator } from '../../providers/orchestrator.js';
import { listProviderAdapters } from '../../providers/registry.js';
import {
  consumeAnthropicSseStream,
  consumeGeminiSseStream,
  consumeOllamaNdjsonStream,
  consumeOpenAiSseStream
} from '../../providers/stream-parsers.js';
import { VaultService } from '../../vault/service.js';

function streamFromChunks(chunks, { contentType = 'text/event-stream', status = 200 } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(c instanceof Uint8Array ? c : enc.encode(c));
      }
      controller.close();
    }
  });
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

describe('M6.0 Unit — Provider Streaming Protocol Parsers & Registry Capabilities', () => {
  it('declares streaming: true and generateStream() on all 9 registered providers', () => {
    const adapters = listProviderAdapters();
    assert.equal(adapters.length, 9);
    for (const adapter of adapters) {
      assert.equal(adapter.capabilities.streaming, true, `${adapter.providerId} should advertise streaming: true`);
      assert.equal(typeof adapter.generateStream, 'function', `${adapter.providerId} should implement generateStream`);
      assert.equal(typeof adapter.generate, 'function', `${adapter.providerId} should preserve generate()`);
    }
  });

  it('parses OpenAI-compatible SSE with multi-event chunks, split UTF-8, empty chunks, and usage', async () => {
    const euro = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"€10"}}]}\n\n');
    const partA = euro.slice(0, 35); // splits multi-byte € code point across transport chunks!
    const partB = euro.slice(35);

    const res = streamFromChunks([
      ': keep-alive\n\n',
      'data: {"choices":[{"delta":{"content":"Hi "}}]}\n\ndata: {"choices":[{"delta":{"content":"there "}}]}\n\n',
      '',
      partA,
      partB,
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}\n\n',
      'data: [DONE]\n\n'
    ]);

    const deltas = [];
    const usages = [];
    const out = await consumeOpenAiSseStream(res, {
      providerId: 'groq',
      displayName: 'Groq',
      onTextDelta: (t) => deltas.push(t),
      onUsage: (u) => usages.push(u)
    });
    assert.equal(out.rawText, 'Hi there €10');
    assert.deepEqual(deltas, ['Hi ', 'there ', '€10']);
    assert.equal(out.finishReason, 'stop');
    assert.deepEqual(out.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18 });
    assert.ok(usages.length >= 1);
  });

  it('parses Anthropic Messages SSE events and rejects error/unexpected EOF', async () => {
    const res = streamFromChunks([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":15}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ]);
    const out = await consumeAnthropicSseStream(res, { providerId: 'anthropic', displayName: 'Anthropic' });
    assert.equal(out.rawText, 'Hello');
    assert.deepEqual(out.usage, { inputTokens: 15, outputTokens: 4, totalTokens: 19 });

    const badEof = streamFromChunks(['event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"cut"}}\n\n']);
    await assert.rejects(() => consumeAnthropicSseStream(badEof, { providerId: 'anthropic', displayName: 'Anthropic' }), /unexpectedly/);

    const errEvt = streamFromChunks(['event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n']);
    await assert.rejects(() => consumeAnthropicSseStream(errEvt, { providerId: 'anthropic', displayName: 'Anthropic' }), { code: 'PROVIDER_RATE_LIMITED' });
  });

  it('parses Gemini SSE stream and rejects SAFETY blocks & missing finishReason', async () => {
    const res = streamFromChunks([
      'data: {"candidates":[{"content":{"parts":[{"text":"Fog "}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"drifts."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":5,"totalTokenCount":14}}\n\n'
    ]);
    const out = await consumeGeminiSseStream(res, {});
    assert.equal(out.rawText, 'Fog drifts.');
    assert.equal(out.finishReason, 'stop');
    assert.deepEqual(out.usage, { inputTokens: 9, outputTokens: 5, totalTokens: 14 });

    const safety = streamFromChunks(['data: {"candidates":[{"finishReason":"SAFETY"}]}\n\n']);
    await assert.rejects(() => consumeGeminiSseStream(safety, {}), /refused/);

    const eof = streamFromChunks(['data: {"candidates":[{"content":{"parts":[{"text":"no end"}]}}]}\n\n']);
    await assert.rejects(() => consumeGeminiSseStream(eof, {}), /unexpectedly/);
  });

  it('parses Ollama NDJSON stream across split lines and enforces byte cap, malformed JSON, and abort', async () => {
    const res = streamFromChunks([
      '{"message":{"content":"One "},"do',
      'ne":false}\n{"message":{"content":"two."},"done":true,"done_reason":"stop","prompt_eval_count":6,"eval_count":3}\n'
    ], { contentType: 'application/x-ndjson' });
    const out = await consumeOllamaNdjsonStream(res, { displayName: 'Ollama' });
    assert.equal(out.rawText, 'One two.');
    assert.deepEqual(out.usage, { inputTokens: 6, outputTokens: 3, totalTokens: 9 });

    const badJson = streamFromChunks(['{bad json}\n'], { contentType: 'application/x-ndjson' });
    await assert.rejects(() => consumeOllamaNdjsonStream(badJson, { displayName: 'Ollama' }), { code: 'INVALID_PROVIDER_RESPONSE' });

    const huge = streamFromChunks(['{"message":{"content":"' + 'a'.repeat(400) + '"},"done":true}\n'], { contentType: 'application/x-ndjson' });
    await assert.rejects(() => consumeOllamaNdjsonStream(huge, { displayName: 'Ollama', maxBytes: 100 }), /maximum allowed size/);

    const ac = new AbortController();
    ac.abort();
    const cancelled = streamFromChunks(['{"message":{"content":"hi"},"done":true}\n']);
    await assert.rejects(() => consumeOllamaNdjsonStream(cancelled, { displayName: 'Ollama', signal: ac.signal }), { code: 'REQUEST_CANCELLED' });
  });

  it('verifies native adapter generateStream() endpoints across all 5 adapter factories', async () => {
    const seen = [];
    const mockFetch = async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body), headers: init.headers });
      if (url.includes('streamGenerateContent')) {
        return streamFromChunks(['data: {"candidates":[{"content":{"parts":[{"text":"gem"}]},"finishReason":"STOP"}]}\n\n']);
      }
      if (url.includes('/v1/messages')) {
        return streamFromChunks([
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ant"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        ]);
      }
      if (url.includes('/api/chat')) {
        return streamFromChunks(['{"message":{"content":"oll"},"done":true}\n'], { contentType: 'application/x-ndjson' });
      }
      return streamFromChunks(['data: {"choices":[{"delta":{"content":"oai"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    };

    const prompt = { system: 's', user: 'u' };
    const rGroq = await createGroqAdapter({ fetchImpl: mockFetch }).generateStream({ requestId: '1', modelId: 'llama-3.1-8b-instant', prompt, apiKey: 'gsk_1' });
    const rGem = await createGeminiAdapter({ fetchImpl: mockFetch }).generateStream({ requestId: '2', modelId: 'gemini-2.0-flash', prompt, apiKey: 'AIza1' });
    const rOai = await createOpenAiCompatibleAdapter({ providerId: 'openai', fixedBaseUrl: 'https://api.openai.com/v1', fetchImpl: mockFetch }).generateStream({ requestId: '3', modelId: 'gpt-4o-mini', prompt, apiKey: 'sk-1' });
    const rAnt = await createAnthropicAdapter({ fetchImpl: mockFetch }).generateStream({ requestId: '4', modelId: 'claude-3-5-haiku-20241022', prompt, apiKey: 'sk-ant-1' });
    const rOll = await createOllamaAdapter({ fetchImpl: mockFetch }).generateStream({ requestId: '5', modelId: 'q4', prompt, runtimeConfig: { baseUrl: 'http://localhost:11434' } });

    assert.equal(rGroq.rawText, 'oai');
    assert.equal(rGem.rawText, 'gem');
    assert.equal(rOai.rawText, 'oai');
    assert.equal(rAnt.rawText, 'ant');
    assert.equal(rOll.rawText, 'oll');
    assert.ok(seen[1].url.endsWith(':streamGenerateContent?alt=sse'));
    assert.equal(seen[0].body.stream, true);
    assert.equal(seen[2].body.stream, true);
    assert.equal(seen[3].body.stream, true);
    assert.equal(seen[4].body.stream, true);
  });
});

describe('M6.0 Unit — Orchestrator executeStructuredStream() Fallback, Rotation & Permits', () => {
  const dirs = [];
  afterEach(async () => {
    while (dirs.length > 0) await fs.rm(dirs.pop(), { recursive: true, force: true });
  });

  async function setupOrch(adapters) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m6-orch-'));
    dirs.push(dir);
    const layout = {
      config: path.join(dir, 'config'),
      vault: path.join(dir, 'vault')
    };
    await fs.mkdir(layout.config, { recursive: true });
    await fs.mkdir(layout.vault, { recursive: true });
    const configStore = new ProviderConfigStore(layout);
    await configStore.load();
    const vaultService = new VaultService(layout, { kdfOverride: { N: 16384 } });
    await vaultService.init();
    const orch = new ProviderOrchestrator(vaultService, configStore, { adapters });
    return { configStore, vaultService, orch };
  }

  it('uses explicit fallback_non_streaming when adapter lacks generateStream', async () => {
    const fallbackAdapter = {
      providerId: 'ollama',
      displayName: 'Legacy Mock',
      apiKeyOptional: true,
      requiresBaseUrl: true,
      capabilities: { streaming: false, modelDiscovery: true },
      seedModels: [],
      async generate() {
        return { rawText: '{"narration":"Fallback prose."}', modelId: 'm1', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, latencyMs: 1, generatedAt: new Date().toISOString() };
      }
    };
    const { configStore, orch } = await setupOrch(new Map([['ollama', fallbackAdapter]]));
    await configStore.updateProviderConfig('ollama', { enabled: true, makeActive: true, baseUrl: 'http://localhost:11434', modelId: 'm1' });

    const events = [];
    const res = await orch.executeStructuredStream({
      requestId: 'r_fb',
      prompt: { system: 's', user: 'u' },
      onEvent: (e) => events.push(e)
    });
    assert.equal(res.deliveryMode, 'fallback_non_streaming');
    assert.equal(events[0].type, 'start');
    assert.equal(events[0].deliveryMode, 'fallback_non_streaming');
    assert.ok(events.some((e) => e.type === 'warning'));
    assert.equal(orch.globalInFlight, 0);
  });

  it('rotates credentials on pre-delta 429, NEVER rotates after emitting first delta, and releases leases/permits', async () => {
    let callNum = 0;
    const streamAdapter = {
      providerId: 'groq',
      displayName: 'Groq',
      apiKeyOptional: false,
      requiresBaseUrl: false,
      capabilities: { streaming: true, modelDiscovery: true },
      seedModels: [],
      async generateStream({ onTextDelta }) {
        callNum += 1;
        if (callNum === 1) {
          const err = new Error('rate limited');
          err.code = 'PROVIDER_RATE_LIMITED';
          err.statusCode = 429;
          throw err;
        }
        onTextDelta('partial');
        if (callNum === 3) {
          const err = new Error('mid-stream failure');
          err.code = 'PROVIDER_UNAVAILABLE';
          err.statusCode = 503;
          throw err;
        }
        return { rawText: 'partial done', modelId: 'm1', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, latencyMs: 1, generatedAt: new Date().toISOString() };
      }
    };

    const { configStore, vaultService, orch } = await setupOrch(new Map([['groq', streamAdapter]]));
    await vaultService.create('correct horse battery staple');
    await vaultService.addCredential({ providerId: 'groq', label: 'Key 1', apiKey: 'gsk_aaaaaaaaaaaaaaaa1111' });
    await vaultService.addCredential({ providerId: 'groq', label: 'Key 2', apiKey: 'gsk_bbbbbbbbbbbbbbbb2222' });
    await configStore.updateProviderConfig('groq', { enabled: true, makeActive: true, selectionMode: 'auto', modelId: 'm1' });

    // Pre-delta 429 rotates cleanly to Key 2 and succeeds
    const ok = await orch.executeStructuredStream({ requestId: 'r_rot', prompt: { system: 's', user: 'u' } });
    assert.equal(ok.rawText, 'partial done');
    assert.equal(callNum, 2);
    assert.equal(orch.globalInFlight, 0);

    // Mid-stream 503 AFTER emitting delta MUST NOT rotate!
    await assert.rejects(
      () => orch.executeStructuredStream({ requestId: 'r_mid', prompt: { system: 's', user: 'u' } }),
      { code: 'PROVIDER_UNAVAILABLE' }
    );
    assert.equal(callNum, 3);
    assert.equal(orch.globalInFlight, 0);
  });
});
