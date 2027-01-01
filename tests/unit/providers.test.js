import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createGeminiAdapter } from '../../providers/adapters/gemini.js';
import { createGroqAdapter } from '../../providers/adapters/groq.js';
import {
  MAX_RESPONSE_BYTES,
  parseStructuredJsonOutput,
  readBoundedUtf8Stream
} from '../../providers/contract.js';
import { buildIntegrationPrompt } from '../../providers/prompt-builder.js';
import { getProviderAdapter, listProviderAdapters } from '../../providers/registry.js';

function makeJsonResponse(obj, { status = 200, headers = {} } = {}) {
  const text = JSON.stringify(obj);
  const bytes = Buffer.from(text, 'utf8');
  return new Response(bytes, {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

describe('M4 — Provider Registry, Prompt Builder & Adapters (Mocked Fetch)', () => {
  it('enforces closed registry and rejects unknown providers', () => {
    const ids = listProviderAdapters().map((a) => a.providerId).sort();
    assert.deepEqual(ids, [
      'anthropic',
      'anthropic_compatible',
      'gemini',
      'groq',
      'local_openai_compatible',
      'ollama',
      'openai',
      'openai_compatible',
      'openrouter'
    ]);
    assert.throws(() => getProviderAdapter('custom-evil'), (err) => err.code === 'PROVIDER_UNSUPPORTED');
  });

  it('constructs strict Groq request with fixed URL, Bearer auth, redirect:error & parses response', async () => {
    let seenUrl;
    let seenInit;
    const groq = createGroqAdapter({
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return makeJsonResponse({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                startingPosition: 'Watch deck',
                narrativeRelationship: 'Relay assistant',
                initialSituation: 'Dusk settles.',
                immediateContext: 'Radio crackles.'
              })
            }
          }],
          usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 }
        });
      }
    });

    const prompt = buildIntegrationPrompt({
      task: 'character_integration_draft',
      language: 'en',
      provenanceReferences: ['metadata'],
      character: { id: 'c1', displayName: 'Nora', profile: {}, relationships: [], knowledge: { knows: [], doesNotKnow: [] }, temporalStates: [] },
      canonContext: { packId: 'p1', worldOverview: {}, canonicalFacts: {}, styleGuidance: {}, opening: {}, documents: [] }
    });
    assert.ok(prompt.user.includes('UNTRUSTED_NARRATIVE_DATA'));
    assert.equal(prompt.user.includes('apiKey'), false);

    const res = await groq.generate({
      requestId: 'req_1',
      modelId: 'llama-3.3-70b-versatile',
      prompt,
      apiKey: 'gsk_fakeKeyValue123456',
      signal: new AbortController().signal
    });
    assert.equal(seenUrl, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(seenInit.redirect, 'error');
    assert.equal(seenInit.headers.Authorization, 'Bearer gsk_fakeKeyValue123456');
    assert.equal(res.usage.totalTokens, 70);

    // Refusal & truncation rejected
    const refused = createGroqAdapter({
      fetchImpl: async () => makeJsonResponse({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] })
    });
    await assert.rejects(() => refused.generate({ requestId: 'r', modelId: 'llama-3.3-70b-versatile', prompt, apiKey: 'gsk_12345678' }), (e) => e.code === 'INVALID_PROVIDER_RESPONSE');

    const truncated = createGroqAdapter({
      fetchImpl: async () => makeJsonResponse({ choices: [{ finish_reason: 'length', message: { content: '{"a":' } }] })
    });
    await assert.rejects(() => truncated.generate({ requestId: 'r', modelId: 'llama-3.3-70b-versatile', prompt, apiKey: 'gsk_12345678' }), (e) => e.code === 'INVALID_PROVIDER_RESPONSE');
  });

  it('constructs strict Gemini request using x-goog-api-key header (never ?key= URL) & redirect:error', async () => {
    let seenUrl;
    let seenInit;
    const gemini = createGeminiAdapter({
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return makeJsonResponse({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: '{"startingPosition":"Gate","narrativeRelationship":"Guard","initialSituation":"Rain","immediateContext":"Lamp"}' }] }
          }],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 20, totalTokenCount: 45 }
        });
      }
    });

    const res = await gemini.generate({
      requestId: 'req_g1',
      modelId: 'gemini-2.0-flash',
      prompt: { system: 'sys', user: 'usr' },
      apiKey: 'AIzaFakeKey1234567890'
    });
    assert.equal(seenUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent');
    assert.equal(seenUrl.includes('key='), false);
    assert.equal(seenInit.headers['x-goog-api-key'], 'AIzaFakeKey1234567890');
    assert.equal(seenInit.redirect, 'error');
    assert.equal(res.usage.totalTokens, 45);

    await assert.rejects(
      () => gemini.generate({ requestId: 'r', modelId: '../bad', prompt: { system: '', user: '' }, apiKey: 'AIzaFakeKey1234567890' }),
      (e) => e.code === 'MODEL_UNSUPPORTED'
    );
  });

  it('enforces streamed response byte cap and strict structured JSON output validation', async () => {
    const bigStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 10));
        controller.close();
      }
    });
    await assert.rejects(
      () => readBoundedUtf8Stream(new Response(bigStream), MAX_RESPONSE_BYTES),
      (e) => e.code === 'INVALID_PROVIDER_RESPONSE'
    );

    const fenced = parseStructuredJsonOutput(
      '```json\n{"startingPosition":"A","narrativeRelationship":"B","initialSituation":"C","immediateContext":"D","proposedNewEntities":[{"name":"Box","isCanon":true}]}\n```'
    );
    assert.equal(fenced.warnings.length, 1);
    assert.equal(fenced.output.proposedNewEntities[0].isCanon, false);

    assert.throws(() => parseStructuredJsonOutput(''), (e) => e.code === 'INVALID_PROVIDER_RESPONSE');
    assert.throws(() => parseStructuredJsonOutput('not json'), (e) => e.code === 'OUTPUT_SCHEMA_INVALID');
    assert.throws(() => parseStructuredJsonOutput('{"__proto__":{"x":1}}'), (e) => e.code === 'OUTPUT_SCHEMA_INVALID');
  });
});
