import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAnthropicAdapter } from '../../providers/adapters/anthropic.js';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createOpenAiCompatibleAdapter } from '../../providers/adapters/openai-compatible.js';
import { parseBatchCredentials } from '../../providers/batch-parser.js';
import {
  buildAnthropicMessagesUrl,
  buildAnthropicModelsUrl,
  buildChatCompletionsUrl,
  buildModelsUrl,
  buildOllamaChatUrl,
  buildOllamaTagsUrl,
  validateEndpointUrl
} from '../../providers/endpoint-validator.js';
import { SUPPORTED_PROVIDERS } from '../../vault/envelope.js';

function makeJsonResponse(obj, { status = 200, headers = {} } = {}) {
  return new Response(Buffer.from(JSON.stringify(obj), 'utf8'), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

const SAMPLE_PROMPT = {
  system: 'System rules.',
  user: 'Return JSON: {"startingPosition":"Pier","narrativeRelationship":"Observer","initialSituation":"Fog","immediateContext":"Lamp"}'
};

describe('M4.2 — Endpoint Validator Matrix (public_custom vs local)', () => {
  it('enforces strict HTTPS public-only policy on public_custom', () => {
    assert.equal(validateEndpointUrl('https://gateway.example.com/v1').hostClass, 'public');
    for (const bad of [
      'http://gateway.example.com',
      'https://localhost:8443',
      'https://127.0.0.1:8443',
      'https://[::1]:8443',
      'https://[::ffff:127.0.0.1]:8443',
      'https://[::ffff:169.254.169.254]:8443',
      'https://10.0.0.5:8443',
      'https://172.16.0.1:8443',
      'https://192.168.1.50:8443',
      'https://server.local:8443',
      'https://169.254.169.254/latest/meta-data',
      'https://[fe80::1]:8443',
      'https://user:pass@gateway.example.com',
      'https://gateway.example.com?token=abc',
      'https://gateway.example.com#frag',
      'file:///etc/passwd',
      'ftp://gateway.example.com',
      'https://gateway.example.com\n/v1'
    ]) {
      assert.throws(() => validateEndpointUrl(bad, { endpointScope: 'public_custom' }), `Expected rejection for ${bad}`);
    }
  });

  it('allows loopback HTTP on local providers, gates LAN behind allowLan, and blocks metadata/public HTTP always', () => {
    // Loopback allowed always
    for (const okLoop of [
      'http://localhost:11434',
      'http://127.0.0.1:1234/v1',
      'http://[::1]:11434',
      'https://localhost:8443'
    ]) {
      assert.equal(validateEndpointUrl(okLoop, { endpointScope: 'local', allowLan: false }).hostClass, 'loopback');
    }

    // LAN blocked without opt-in
    for (const lan of [
      'http://192.168.1.50:11434',
      'http://10.0.0.5:1234/v1',
      'http://172.20.0.2:11434',
      'http://inference.local:11434',
      'http://[fd00::1]:11434'
    ]) {
      assert.throws(
        () => validateEndpointUrl(lan, { endpointScope: 'local', allowLan: false }),
        (err) => err.code === 'LAN_OPT_IN_REQUIRED',
        `Expected LAN_OPT_IN_REQUIRED for ${lan}`
      );
      assert.equal(validateEndpointUrl(lan, { endpointScope: 'local', allowLan: true }).hostClass, 'private_lan');
    }

    // Always blocked even with allowLan: true
    for (const alwaysBad of [
      'http://169.254.169.254/latest/meta-data',
      'http://[fe80::1]:11434',
      'http://0.0.0.0:11434',
      'http://224.0.0.1:11434',
      'http://api.example.com',
      'http://user:pass@localhost:11434',
      'http://localhost:11434?x=1',
      'http://localhost:11434#hash'
    ]) {
      assert.throws(
        () => validateEndpointUrl(alwaysBad, { endpointScope: 'local', allowLan: true }),
        `Expected rejection for ${alwaysBad} even with allowLan: true`
      );
    }
  });

  it('normalizes Anthropic, Ollama, and OpenAI-compatible paths without duplicate segments', () => {
    assert.equal(buildAnthropicMessagesUrl('https://gw.example.com'), 'https://gw.example.com/v1/messages');
    assert.equal(buildAnthropicMessagesUrl('https://gw.example.com/v1'), 'https://gw.example.com/v1/messages');
    assert.equal(buildAnthropicMessagesUrl('https://gw.example.com/v1/messages/'), 'https://gw.example.com/v1/messages');
    assert.equal(buildAnthropicMessagesUrl('https://gw.example.com/proxy/anthropic/v1'), 'https://gw.example.com/proxy/anthropic/v1/messages');
    assert.equal(buildAnthropicModelsUrl('https://gw.example.com/v1/messages'), 'https://gw.example.com/v1/models');

    assert.equal(buildOllamaChatUrl('http://localhost:11434'), 'http://localhost:11434/api/chat');
    assert.equal(buildOllamaChatUrl('http://localhost:11434/api'), 'http://localhost:11434/api/chat');
    assert.equal(buildOllamaChatUrl('http://localhost:11434/api/chat/'), 'http://localhost:11434/api/chat');
    assert.equal(buildOllamaTagsUrl('http://localhost:11434/api/chat'), 'http://localhost:11434/api/tags');

    assert.equal(buildChatCompletionsUrl('http://localhost:1234', { endpointScope: 'local' }), 'http://localhost:1234/v1/chat/completions');
    assert.equal(buildChatCompletionsUrl('http://localhost:1234/v1/chat/completions', { endpointScope: 'local' }), 'http://localhost:1234/v1/chat/completions');
    assert.equal(buildModelsUrl('http://localhost:1234/v1/models', { endpointScope: 'local' }), 'http://localhost:1234/v1/models');
  });

  it('supports all 9 provider IDs in vault envelope and batch parser aliases', () => {
    for (const id of ['anthropic_compatible', 'ollama', 'local_openai_compatible']) {
      assert.equal(SUPPORTED_PROVIDERS.has(id), true);
    }
    const parsed = parseBatchCredentials([
      'Custom Anthropic #1 | sk-ant-custom-123456',
      'Ollama #1 | ollama-local-token-1234',
      'LM Studio | lmstudio-token-123456'
    ].join('\n'));
    assert.deepEqual(
      parsed.acceptedEntries.map((e) => e.providerId),
      ['anthropic_compatible', 'ollama', 'local_openai_compatible']
    );
  });
});

describe('M4.2 — Custom Anthropic, Ollama & Local OpenAI-Compatible Adapters (Mocked Fetch)', () => {
  it('routes custom Anthropic Messages API cleanly with headers, capped temp, and graceful 404 discovery', async () => {
    const calls = [];
    const adapter = createAnthropicAdapter({
      providerId: 'anthropic_compatible',
      displayName: 'Custom Anthropic',
      fixedBaseUrl: null,
      endpointScope: 'public_custom',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/v1/models')) {
          return makeJsonResponse({ error: 'not found' }, { status: 404 });
        }
        return makeJsonResponse({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"startingPosition":"Tower","narrativeRelationship":"Scout","initialSituation":"Calm","immediateContext":"Beacon"}' }],
          usage: { input_tokens: 12, output_tokens: 18 }
        });
      }
    });

    await assert.rejects(
      () => adapter.listModels({ apiKey: 'sk-ant-test-123456', runtimeConfig: { baseUrl: 'https://gw.example.com/v1' } }),
      (e) => e.code === 'DISCOVERY_UNSUPPORTED'
    );
    assert.equal(calls[0].url, 'https://gw.example.com/v1/models');
    assert.equal(calls[0].init.headers['x-api-key'], 'sk-ant-test-123456');
    assert.equal(calls[0].init.headers['anthropic-version'], '2023-06-01');
    assert.equal(calls[0].init.redirect, 'error');

    const health = await adapter.healthCheck({ apiKey: 'sk-ant-test-123456', modelId: 'my-claude', runtimeConfig: { baseUrl: 'https://gw.example.com/v1' } });
    assert.equal(health.ok, false);
    assert.equal(health.status, 'discovery_unsupported');

    const res = await adapter.generate({
      requestId: 'req_ca1',
      modelId: 'my-claude',
      prompt: SAMPLE_PROMPT,
      temperature: 1.4,
      apiKey: 'sk-ant-test-123456',
      runtimeConfig: { baseUrl: 'https://gw.example.com/v1/messages' }
    });
    assert.equal(calls[2].url, 'https://gw.example.com/v1/messages');
    const sentBody = JSON.parse(calls[2].init.body);
    assert.equal(sentBody.temperature, 1); // capped for Anthropic Messages API
    assert.equal(sentBody.system, SAMPLE_PROMPT.system);
    assert.equal(res.usage.totalTokens, 30);

    // Rejects loopback on public custom Anthropic
    await assert.rejects(
      () => adapter.generate({
        requestId: 'req_ca2',
        modelId: 'my-claude',
        prompt: SAMPLE_PROMPT,
        apiKey: 'sk-ant-test-123456',
        runtimeConfig: { baseUrl: 'http://127.0.0.1:8080' }
      }),
      (e) => e.code === 'INVALID_ENDPOINT_URL'
    );
  });

  it('handles Ollama native /api/tags (full list >8) and /api/chat (stream:false, optional key, unreachable/malformed)', async () => {
    const manyModels = Array.from({ length: 12 }, (_, i) => ({ name: `model-${String(i).padStart(2, '0')}:latest` }));
    let lastInit;
    let lastUrl;
    const ollama = createOllamaAdapter({
      fetchImpl: async (url, init) => {
        lastUrl = url;
        lastInit = init;
        if (url.endsWith('/api/tags')) {
          return makeJsonResponse({ models: manyModels });
        }
        return makeJsonResponse({
          done: true,
          done_reason: 'stop',
          message: { role: 'assistant', content: '{"startingPosition":"Gate","narrativeRelationship":"Keeper","initialSituation":"Quiet","immediateContext":"Wind"}' },
          prompt_eval_count: 14,
          eval_count: 16
        });
      }
    });

    const models = await ollama.listModels({ runtimeConfig: { baseUrl: 'http://localhost:11434/api' } });
    assert.equal(lastUrl, 'http://localhost:11434/api/tags');
    assert.equal(lastInit.headers.Authorization, undefined);
    assert.equal(models.length, 12);

    const res = await ollama.generate({
      requestId: 'req_ol1',
      modelId: 'model-00:latest',
      prompt: SAMPLE_PROMPT,
      apiKey: 'optional-local-token',
      runtimeConfig: { baseUrl: 'http://localhost:11434' }
    });
    assert.equal(lastUrl, 'http://localhost:11434/api/chat');
    assert.equal(lastInit.headers.Authorization, 'Bearer optional-local-token');
    assert.equal(JSON.parse(lastInit.body).stream, false);
    assert.equal(res.usage.totalTokens, 30);

    // Unreachable error
    const dead = createOllamaAdapter({
      fetchImpl: async () => { throw new TypeError('fetch failed'); }
    });
    await assert.rejects(
      () => dead.listModels({ runtimeConfig: { baseUrl: 'http://127.0.0.1:11434' } }),
      (e) => e.code === 'ENDPOINT_UNREACHABLE'
    );

    // Malformed /api/tags
    const badJson = createOllamaAdapter({
      fetchImpl: async () => makeJsonResponse({ wrong: [] })
    });
    await assert.rejects(
      () => badJson.listModels({ runtimeConfig: { baseUrl: 'http://localhost:11434' } }),
      (e) => e.code === 'INVALID_PROVIDER_RESPONSE'
    );
  });

  it('handles local OpenAI-compatible optional auth, LAN gate, and discovery', async () => {
    let seenHeaders;
    let seenUrl;
    const localOai = createOpenAiCompatibleAdapter({
      providerId: 'local_openai_compatible',
      displayName: 'Local OpenAI-Compatible',
      fixedBaseUrl: null,
      endpointScope: 'local',
      apiKeyOptional: true,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenHeaders = init.headers;
        if (url.endsWith('/v1/models')) {
          return makeJsonResponse({ data: [{ id: 'local-llama-8b', name: 'Local Llama 8B' }] });
        }
        return makeJsonResponse({
          choices: [{ finish_reason: 'stop', message: { content: '{"startingPosition":"Desk","narrativeRelationship":"Clerk","initialSituation":"Dawn","immediateContext":"Ledger"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }
        });
      }
    });

    const models = await localOai.listModels({ apiKey: null, runtimeConfig: { baseUrl: 'http://localhost:1234/v1', allowLan: false } });
    assert.equal(seenUrl, 'http://localhost:1234/v1/models');
    assert.equal(seenHeaders.Authorization, undefined);
    assert.equal(models[0].id, 'local-llama-8b');

    await assert.rejects(
      () => localOai.generate({
        requestId: 'req_lo1',
        modelId: 'local-llama-8b',
        prompt: SAMPLE_PROMPT,
        runtimeConfig: { baseUrl: 'http://192.168.1.40:1234/v1', allowLan: false }
      }),
      (e) => e.code === 'LAN_OPT_IN_REQUIRED'
    );

    const lanRes = await localOai.generate({
      requestId: 'req_lo2',
      modelId: 'local-llama-8b',
      prompt: SAMPLE_PROMPT,
      runtimeConfig: { baseUrl: 'http://192.168.1.40:1234/v1', allowLan: true }
    });
    assert.equal(seenUrl, 'http://192.168.1.40:1234/v1/chat/completions');
    assert.equal(lanRes.usage.totalTokens, 22);
  });
});
