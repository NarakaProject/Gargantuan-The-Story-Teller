import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAnthropicAdapter } from '../../providers/adapters/anthropic.js';
import { createOpenAiCompatibleAdapter } from '../../providers/adapters/openai-compatible.js';
import {
  keyFingerprint,
  parseBatchCredentials,
  resolveProviderAlias,
  sanitizeBatchPreview
} from '../../providers/batch-parser.js';
import {
  buildChatCompletionsUrl,
  normalizeOpenAiCompatibleBaseUrl
} from '../../providers/endpoint-validator.js';

function makeJsonRes(obj, status = 200) {
  return new Response(Buffer.from(JSON.stringify(obj), 'utf8'), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('M4.1 — Batch API-Key Parser', () => {
  it('parses numbered & unnumbered entries, CRLF, aliases, duplicates, invalid & unsupported safely', () => {
    const existing = new Set([keyFingerprint('gsk_existingVaultKey1111')]);
    const text = [
      'Groq #1 | gsk_newValidGroqKey1234',
      '',
      '  Google Gemini #2  |  AIzaNewValidGeminiKey5678  ',
      'OpenAI | sk-validOpenAiKey9999',
      'OpenRouter #1 | sk-or-validRouterKey4321',
      'Claude #1 | sk-ant-validAnthropicKey8765',
      'Groq #9 | gsk_newValidGroqKey1234', // dup in batch
      'Groq #8 | gsk_existingVaultKey1111', // dup existing
      'UnknownAI #1 | unk_someUnsupportedKey123', // unsupported
      'malformed line without separator', // invalid
      'Groq #4 | short' // invalid key length
    ].join('\r\n');

    const parsed = parseBatchCredentials(text, existing);
    const preview = sanitizeBatchPreview(parsed);
    assert.deepEqual(preview.counts, {
      valid: 5,
      invalid: 2,
      duplicateInBatch: 1,
      duplicateExisting: 1,
      unsupported: 1
    });

    // Preview must NEVER expose raw API keys
    const serialized = JSON.stringify(preview);
    assert.equal(serialized.includes('gsk_newValidGroqKey1234'), false);
    assert.equal(serialized.includes('AIzaNewValidGeminiKey5678'), false);
    assert.equal(serialized.includes('sk-ant-validAnthropicKey8765'), false);
    assert.equal(preview.valid[0].keyMask, '****...1234');
    assert.equal(resolveProviderAlias('Google Gemini #12'), 'gemini');
    assert.equal(resolveProviderAlias('Claude #1'), 'anthropic');
    assert.equal(resolveProviderAlias('OpenAI-Compatible'), 'openai_compatible');
  });
});

describe('M4.1 — Endpoint Validator (SSRF & Path Normalization)', () => {
  it('normalizes trailing slashes and avoids /v1/v1/chat/completions duplication', () => {
    assert.equal(buildChatCompletionsUrl('https://api.example.com'), 'https://api.example.com/v1/chat/completions');
    assert.equal(buildChatCompletionsUrl('https://api.example.com/'), 'https://api.example.com/v1/chat/completions');
    assert.equal(buildChatCompletionsUrl('https://api.example.com/v1'), 'https://api.example.com/v1/chat/completions');
    assert.equal(buildChatCompletionsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
    assert.equal(buildChatCompletionsUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
    assert.equal(normalizeOpenAiCompatibleBaseUrl('https://proxy.example.com/openai/v1'), 'https://proxy.example.com/openai');
  });

  it('blocks insecure schemes, URL credentials, query strings, loopback & private/link-local SSRF targets', () => {
    for (const bad of [
      'http://api.example.com/v1',
      'file:///etc/passwd',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?key=abc',
      'https://localhost:8080/v1',
      'https://127.0.0.1/v1',
      'https://10.0.0.5/v1',
      'https://172.16.0.10/v1',
      'https://192.168.1.1/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/v1',
      'https://[fe80::1]/v1',
      'https://[fc00::1]/v1',
      'not-a-url'
    ]) {
      assert.throws(() => normalizeOpenAiCompatibleBaseUrl(bad), `Expected rejection for ${bad}`);
    }
  });
});

describe('M4.1 — OpenAI-Compatible, OpenRouter & Native Anthropic Adapters', () => {
  it('supports OpenRouter attribution headers & generic OpenAI-compatible path normalization', async () => {
    let seenUrl;
    let seenHeaders;
    const router = createOpenAiCompatibleAdapter({
      providerId: 'openrouter',
      displayName: 'OpenRouter',
      fixedBaseUrl: 'https://openrouter.ai/api/v1',
      supportsAttributionHeaders: true,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenHeaders = init.headers;
        assert.equal(init.redirect, 'error');
        return makeJsonRes({
          choices: [{ finish_reason: 'stop', message: { content: '{"startingPosition":"A","narrativeRelationship":"B","initialSituation":"C","immediateContext":"D"}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 }
        });
      }
    });

    const out = await router.generate({
      requestId: 'req_or',
      modelId: 'openai/gpt-4o-mini',
      prompt: { system: 's', user: 'u' },
      apiKey: 'sk-or-fakeKey123456',
      runtimeConfig: { httpReferer: 'https://gargantuan.local', xTitle: 'Gargantuan' }
    });
    assert.equal(seenUrl, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(seenHeaders.Authorization, 'Bearer sk-or-fakeKey123456');
    assert.equal(seenHeaders['HTTP-Referer'], 'https://gargantuan.local');
    assert.equal(seenHeaders['X-Title'], 'Gargantuan');
    assert.equal(out.usage.totalTokens, 30);
  });

  it('implements native Anthropic Messages API (/v1/messages, x-api-key, anthropic-version, refusal/truncation)', async () => {
    let seenUrl;
    let seenInit;
    const anthropic = createAnthropicAdapter({
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return makeJsonRes({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"startingPosition":"Pier","narrativeRelationship":"Scout","initialSituation":"Fog","immediateContext":"Bell"}' }],
          usage: { input_tokens: 31, output_tokens: 19 }
        });
      }
    });

    const out = await anthropic.generate({
      requestId: 'req_ant',
      modelId: 'claude-3-5-sonnet-20241022',
      prompt: { system: 'sys', user: 'usr' },
      temperature: 1.4,
      maxOutputTokens: 900,
      apiKey: 'sk-ant-fakeKey987654'
    });
    assert.equal(seenUrl, 'https://api.anthropic.com/v1/messages');
    assert.equal(seenInit.redirect, 'error');
    assert.equal(seenInit.headers['x-api-key'], 'sk-ant-fakeKey987654');
    assert.equal(seenInit.headers['anthropic-version'], '2023-06-01');
    const parsedBody = JSON.parse(seenInit.body);
    assert.equal(parsedBody.system, 'sys');
    assert.equal(parsedBody.temperature, 1); // capped to Anthropic max 1.0
    assert.equal(out.usage.totalTokens, 50);

    // Refusal & max_tokens truncation rejected
    const refused = createAnthropicAdapter({
      fetchImpl: async () => makeJsonRes({ stop_reason: 'refusal', content: [] })
    });
    await assert.rejects(
      () => refused.generate({ requestId: 'r', modelId: 'claude-3-5-sonnet-20241022', prompt: { system: '', user: '' }, apiKey: 'sk-ant-12345678' }),
      (e) => e.code === 'INVALID_PROVIDER_RESPONSE'
    );

    const truncated = createAnthropicAdapter({
      fetchImpl: async () => makeJsonRes({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"a":' }] })
    });
    await assert.rejects(
      () => truncated.generate({ requestId: 'r', modelId: 'claude-3-5-sonnet-20241022', prompt: { system: '', user: '' }, apiKey: 'sk-ant-12345678' }),
      (e) => e.code === 'INVALID_PROVIDER_RESPONSE'
    );
  });
});
