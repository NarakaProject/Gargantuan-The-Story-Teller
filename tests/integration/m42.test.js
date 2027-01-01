import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createAnthropicAdapter } from '../../providers/adapters/anthropic.js';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createOpenAiCompatibleAdapter } from '../../providers/adapters/openai-compatible.js';
import { ProviderConfigStore } from '../../providers/config-store.js';
import { createAppServer } from '../../server/index.js';

const FAST_KDF = { N: 16384, r: 8, p: 1 };
const TEST_SECRET = 'm42-local-test-passphrase';

function makeJsonResponse(obj, { status = 200 } = {}) {
  return new Response(Buffer.from(JSON.stringify(obj), 'utf8'), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

async function startTestServer(deps = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m42-int-'));
  const app = await createAppServer({ host: '127.0.0.1', port: 0, dataDir: dir }, { kdfOverride: FAST_KDF, ...deps });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const req = async (method, urlPath, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: baseUrl,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  return { app, dir, req, close: async () => {
    await new Promise((r) => app.server.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  } };
}

describe('M4.2 — Migration, Local Optional-Key Providers, Discovery Dedup/Cache & API Security', () => {
  let active = null;
  afterEach(async () => {
    if (active) {
      await active.close();
      active = null;
    }
  });

  it('migrates v1.1.0 provider config to v1.2.0 idempotently without losing existing selections', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m42-mig-'));
    try {
      const cfgPath = path.join(tmp, 'providers.json');
      await fs.writeFile(cfgPath, JSON.stringify({
        schemaVersion: '1.1.0',
        activeProviderId: 'openrouter',
        providers: {
          openrouter: {
            enabled: true,
            selectionMode: 'auto',
            modelId: 'openai/gpt-4o',
            activeCredentialId: 'cred_existing123',
            poolCursor: 2,
            temperature: 0.9,
            maxOutputTokens: 2048,
            httpReferer: 'https://example.local',
            xTitle: 'Test App'
          }
        },
        credentialMeta: {
          cred_existing123: { enabled: true, healthState: 'healthy', consecutiveFailures: 0 }
        }
      }), 'utf8');

      const store = new ProviderConfigStore({ config: tmp });
      const first = await store.load();
      assert.equal(first.schemaVersion, '1.2.0');
      assert.equal(first.activeProviderId, 'openrouter');
      assert.equal(first.providers.openrouter.modelId, 'openai/gpt-4o');
      assert.equal(first.providers.openrouter.selectionMode, 'auto');
      assert.equal(first.providers.openrouter.poolCursor, 2);
      assert.equal(first.providers.openrouter.activeCredentialId, 'cred_existing123');
      assert.equal(first.providers.openrouter.httpReferer, 'https://example.local');
      assert.equal(first.providers.anthropic_compatible.baseUrl, '');
      assert.equal(first.providers.ollama.allowLan, false);
      assert.equal(first.providers.ollama.baseUrl, 'http://localhost:11434');
      assert.equal(first.providers.local_openai_compatible.allowLan, false);
      assert.equal(first.providers.local_openai_compatible.baseUrl, 'http://localhost:1234/v1');
      assert.equal(first.credentialMeta.cred_existing123.healthState, 'healthy');

      // Second load is strictly idempotent
      const second = await store.load();
      assert.deepEqual(second, first);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('supports Ollama discovery (full >15 list, dedup, cache, refresh) & generation while vault is locked', async () => {
    let tagsCalls = 0;
    let shouldFailTags = false;
    const fifteenModels = Array.from({ length: 16 }, (_, i) => ({ name: `local-story-${String(i).padStart(2, '0')}:q4` }));

    const fakeOllama = createOllamaAdapter({
      fetchImpl: async (url) => {
        if (url.endsWith('/api/tags')) {
          tagsCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          if (shouldFailTags) throw new TypeError('connection refused');
          return makeJsonResponse({ models: fifteenModels });
        }
        return makeJsonResponse({
          done: true,
          done_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              startingPosition: 'Alpine radio room',
              narrativeRelationship: 'Night operator',
              initialSituation: 'Signal fades under snow.',
              immediateContext: 'Gauge clicks.'
            })
          },
          prompt_eval_count: 20,
          eval_count: 25
        });
      }
    });

    active = await startTestServer({
      providerAdapters: new Map([['ollama', fakeOllama]])
    });

    // Vault is uninitialized — Ollama still works cleanly!
    const vaultRes = await active.req('GET', '/api/vault/status');
    assert.equal(vaultRes.data.vault.state, 'uninitialized');

    const cfgRes = await active.req('PUT', '/api/providers/ollama/config', {
      enabled: true,
      makeActive: true,
      baseUrl: 'http://localhost:11434/api',
      modelId: 'local-story-05:q4'
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.ready, true);
    const ollamaDto = cfgRes.data.providers.find((p) => p.providerId === 'ollama');
    assert.equal(ollamaDto.config.baseUrl, 'http://localhost:11434');
    assert.equal(ollamaDto.credentialStatus, 'optional');

    // In-flight deduplication: 2 concurrent discovery calls hit fetch once
    const [d1, d2] = await Promise.all([
      active.req('GET', '/api/providers/ollama/models'),
      active.req('GET', '/api/providers/ollama/models')
    ]);
    assert.equal(d1.status, 200);
    assert.equal(d1.data.status, 'ready');
    assert.equal(d1.data.models.length, 16); // full list, zero truncation
    assert.equal(d2.data.models.length, 16);
    assert.equal(tagsCalls, 1);

    // Cache hit on next call
    const d3 = await active.req('GET', '/api/providers/ollama/models');
    assert.equal(d3.data.cached, true);
    assert.equal(tagsCalls, 1);

    // Forced refresh bypasses cache & failure preserves saved modelId
    shouldFailTags = true;
    const dFail = await active.req('GET', '/api/providers/ollama/models?refresh=true');
    assert.equal(dFail.status, 200);
    assert.equal(dFail.data.status, 'unreachable');
    assert.equal(dFail.data.errorCode, 'ENDPOINT_UNREACHABLE');
    assert.equal(tagsCalls, 2);

    const afterFail = await active.req('GET', '/api/providers');
    assert.equal(afterFail.data.providers.find((p) => p.providerId === 'ollama').config.modelId, 'local-story-05:q4');

    // Direct generation works with vault uninitialized and no API key
    const gen = await active.app.providerOrchestrator.generate({
      requestId: 'req_m42_ol',
      task: 'character_integration_draft',
      language: 'en',
      provenanceReferences: ['metadata'],
      character: { id: 'char_1', displayName: 'Toma', profile: {}, relationships: [], knowledge: { knows: [], doesNotKnow: [] }, temporalStates: [] },
      canonContext: { packId: 'pack_1', worldOverview: {}, canonicalFacts: {}, styleGuidance: {}, opening: {}, documents: [] }
    });
    assert.equal(gen.meta.providerId, 'ollama');
    assert.equal(gen.meta.credentialId, null);
    assert.equal(gen.output.startingPosition, 'Alpine radio room');
  });

  it('enforces LAN opt-in toggle and custom Anthropic SSRF guard & credential rotation via HTTP API', async () => {
    const customAnthropicCalls = [];
    const customAnthropic = createAnthropicAdapter({
      providerId: 'anthropic_compatible',
      displayName: 'Custom Anthropic Messages',
      fixedBaseUrl: null,
      endpointScope: 'public_custom',
      fetchImpl: async (url, init) => {
        customAnthropicCalls.push(init.headers['x-api-key']);
        if (customAnthropicCalls.length === 1) {
          return makeJsonResponse({ error: 'rate limited' }, { status: 429 });
        }
        return makeJsonResponse({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"startingPosition":"Ridge","narrativeRelationship":"Courier","initialSituation":"Snow","immediateContext":"Pack"}' }],
          usage: { input_tokens: 10, output_tokens: 15 }
        });
      }
    });

    active = await startTestServer({
      providerAdapters: new Map([
        ['anthropic_compatible', customAnthropic],
        ['local_openai_compatible', createOpenAiCompatibleAdapter({
          providerId: 'local_openai_compatible',
          displayName: 'Local OpenAI-Compatible',
          fixedBaseUrl: null,
          endpointScope: 'local',
          apiKeyOptional: true,
          fetchImpl: async () => makeJsonResponse({ data: [{ id: 'local-qwen' }] })
        })]
      ])
    });

    // Reject LAN URL without allowLan
    const lanDenied = await active.req('PUT', '/api/providers/ollama/config', {
      baseUrl: 'http://192.168.1.25:11434'
    });
    assert.equal(lanDenied.status, 400);
    assert.equal(lanDenied.data.error.code, 'LAN_OPT_IN_REQUIRED');

    // Allow LAN URL when explicitly opted in in same PATCH
    const lanAllowed = await active.req('PUT', '/api/providers/ollama/config', {
      allowLan: true,
      baseUrl: 'http://192.168.1.25:11434'
    });
    assert.equal(lanAllowed.status, 200);

    // Turning allowLan back off while LAN baseUrl is active is rejected
    const lanDisableConflict = await active.req('PUT', '/api/providers/ollama/config', {
      allowLan: false
    });
    assert.equal(lanDisableConflict.status, 400);
    assert.equal(lanDisableConflict.data.error.code, 'LAN_OPT_IN_REQUIRED');

    // Reject SSRF on custom Anthropic endpoint
    for (const badUrl of ['http://gw.example.com', 'https://127.0.0.1:8080', 'https://169.254.169.254']) {
      const denied = await active.req('PUT', '/api/providers/anthropic_compatible/config', { baseUrl: badUrl });
      assert.equal(denied.status, 400);
    }

    // Configure valid custom Anthropic + 2 pooled keys and verify rotation on 429
    await active.req('POST', '/api/vault/create', { masterSecret: TEST_SECRET });
    await active.req('POST', '/api/vault/credentials', {
      providerId: 'anthropic_compatible',
      label: 'GW #1',
      apiKey: 'sk-ant-gw-first-111111'
    });
    await active.req('POST', '/api/vault/credentials', {
      providerId: 'anthropic_compatible',
      label: 'GW #2',
      apiKey: 'sk-ant-gw-second-222222'
    });
    await active.req('PUT', '/api/providers/anthropic_compatible/config', {
      enabled: true,
      makeActive: true,
      selectionMode: 'auto',
      baseUrl: 'https://gateway.example.com/v1',
      modelId: 'claude-custom-sonnet'
    });

    const gen = await active.app.providerOrchestrator.generate({
      requestId: 'req_m42_ca_rot',
      task: 'character_integration_draft',
      language: 'en',
      provenanceReferences: ['metadata'],
      character: { id: 'char_2', displayName: 'Mina', profile: {}, relationships: [], knowledge: { knows: [], doesNotKnow: [] }, temporalStates: [] },
      canonContext: { packId: 'pack_1', worldOverview: {}, canonicalFacts: {}, styleGuidance: {}, opening: {}, documents: [] }
    });
    assert.equal(gen.meta.providerId, 'anthropic_compatible');
    assert.equal(customAnthropicCalls.length, 2);
    assert.notEqual(customAnthropicCalls[0], customAnthropicCalls[1]);
  });
});
