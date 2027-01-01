import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ProviderConfigStore } from '../../providers/config-store.js';
import { makeProviderError } from '../../providers/contract.js';
import { ProviderOrchestrator } from '../../providers/orchestrator.js';
import { createLogger } from '../../security/redactor.js';
import { createAppServer } from '../../server/index.js';
import { ensureDataLayout } from '../../storage/paths.js';
import { VaultService } from '../../vault/service.js';

function jsonReq(port, method, reqPath, payload) {
  return new Promise((resolve, reject) => {
    const body = payload !== undefined ? JSON.stringify(payload) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

let tempDir;
let server;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m41-'));
});

afterEach(async () => {
  if (server) {
    await new Promise((r) => server.close(r));
    server = null;
  }
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('M4.1 — Credential Pool, Rotation, Cooldowns, Migration & Batch HTTP API', () => {
  it('migrates M4 v1.0.0 providers.json idempotently preserving activeCredentialId & manual mode', async () => {
    const layout = await ensureDataLayout(tempDir);
    const legacy = {
      schemaVersion: '1.0.0',
      activeProviderId: 'gemini',
      providers: {
        groq: { modelId: 'llama-3.1-8b-instant', activeCredentialId: 'cred_oldgroq1234', temperature: 0.5, maxOutputTokens: 800 },
        gemini: { modelId: 'gemini-2.0-flash', activeCredentialId: 'cred_oldgem1234', temperature: 0.9, maxOutputTokens: 1500 }
      }
    };
    await fs.writeFile(path.join(layout.config, 'providers.json'), JSON.stringify(legacy), 'utf8');

    const store = new ProviderConfigStore(layout);
    const m1 = await store.load();
    assert.equal(m1.schemaVersion, '1.1.0');
    assert.equal(m1.activeProviderId, 'gemini');
    assert.equal(m1.providers.groq.activeCredentialId, 'cred_oldgroq1234');
    assert.equal(m1.providers.groq.selectionMode, 'manual');
    assert.equal(m1.providers.gemini.modelId, 'gemini-2.0-flash');

    // Second load is idempotent
    const m2 = await store.load();
    assert.deepEqual(m2, m1);
  });

  it('rotates deterministically, honors 401 invalid, 429 cooldown & expiry, 503 temp unavailable & 400 non-rotation', async () => {
    const layout = await ensureDataLayout(tempDir);
    let clock = 1_000_000;
    const vault = new VaultService(layout, { kdfOverride: { N: 16384 }, now: () => clock });
    await vault.init();
    await vault.create('pool-rotation-master-secret');
    const c1 = await vault.addCredential({ providerId: 'groq', label: 'K1', apiKey: 'gsk_poolKeyOne111111' });
    clock += 1000;
    const c2 = await vault.addCredential({ providerId: 'groq', label: 'K2', apiKey: 'gsk_poolKeyTwo222222' });
    clock += 1000;
    const c3 = await vault.addCredential({ providerId: 'groq', label: 'K3', apiKey: 'gsk_poolKeyThree3333' });

    const cfgStore = new ProviderConfigStore(layout);
    await cfgStore.load();
    await cfgStore.updateProviderConfig('groq', { selectionMode: 'auto', enabled: true, modelId: 'llama-3.3-70b-versatile' });

    const usedKeys = [];
    let behavior = () => 'ok';
    const fakeGroq = {
      providerId: 'groq',
      displayName: 'Groq',
      capabilities: { structuredJson: true, systemRole: true, temperature: true, maxOutputTokens: true, streaming: false, modelDiscovery: true },
      seedModels: [],
      listModels: async () => [],
      healthCheck: async () => ({ ok: true, status: 'ready', latencyMs: 1, errorCode: null }),
      generate: async ({ apiKey, requestId, modelId }) => {
        usedKeys.push(apiKey);
        const mode = behavior(apiKey);
        if (mode === '401') throw makeProviderError(401, 'INVALID_CREDENTIAL', 'Bad key');
        if (mode === '429') throw makeProviderError(429, 'PROVIDER_RATE_LIMITED', 'Rate limited', { retryAfterMs: 10_000 });
        if (mode === '503') throw makeProviderError(503, 'PROVIDER_UNAVAILABLE', 'Temp outage');
        if (mode === '400') throw makeProviderError(400, 'MODEL_UNSUPPORTED', 'Bad model');
        return {
          requestId,
          providerId: 'groq',
          modelId,
          rawText: JSON.stringify({ startingPosition: 'A', narrativeRelationship: 'B', initialSituation: 'C', immediateContext: 'D' }),
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          latencyMs: 1,
          generatedAt: new Date(clock).toISOString()
        };
      }
    };

    const orch = new ProviderOrchestrator(vault, cfgStore, {
      adapters: new Map([['groq', fakeGroq]]),
      now: () => clock
    });

    const mkReq = (id) => ({
      requestId: id,
      task: 'character_integration_draft',
      language: 'en',
      character: { id: 'c1', displayName: 'Nora', profile: {}, relationships: [], knowledge: { knows: [], doesNotKnow: [] }, temporalStates: [] },
      canonContext: { packId: 'p1', worldOverview: {}, canonicalFacts: {}, styleGuidance: {}, opening: {}, documents: [] },
      provenanceReferences: []
    });

    // Newly saved keys start as 'unknown' (NOT falsely healthy)
    assert.equal(cfgStore.getCredentialMeta(c1.id).healthState, 'unknown');

    // Deterministic round-robin across 3 healthy keys
    await orch.generate(mkReq('r1'));
    await orch.generate(mkReq('r2'));
    await orch.generate(mkReq('r3'));
    assert.deepEqual(usedKeys.slice(0, 3), ['gsk_poolKeyOne111111', 'gsk_poolKeyTwo222222', 'gsk_poolKeyThree3333']);

    // 401 marks K1 invalid and rotates immediately to K2
    usedKeys.length = 0;
    behavior = (k) => (k === 'gsk_poolKeyOne111111' ? '401' : 'ok');
    await orch.generate(mkReq('r4'));
    assert.deepEqual(usedKeys, ['gsk_poolKeyOne111111', 'gsk_poolKeyTwo222222']);
    assert.equal(cfgStore.getCredentialMeta(c1.id).healthState, 'invalid');

    // 429 marks K2 rate_limited with 10s cooldown; skips K2 until clock passes cooldown
    usedKeys.length = 0;
    behavior = (k) => (k === 'gsk_poolKeyTwo222222' ? '429' : 'ok');
    await orch.generate(mkReq('r5'));
    assert.equal(cfgStore.getCredentialMeta(c2.id).healthState, 'rate_limited');
    assert.ok(usedKeys.includes('gsk_poolKeyThree3333'));

    usedKeys.length = 0;
    behavior = () => 'ok';
    await orch.generate(mkReq('r6'));
    assert.deepEqual(usedKeys, ['gsk_poolKeyThree3333']); // K1 invalid, K2 in cooldown

    // Advance clock past cooldown -> K2 eligible again!
    clock += 11_000;
    usedKeys.length = 0;
    await orch.generate(mkReq('r7'));
    assert.deepEqual(usedKeys, ['gsk_poolKeyTwo222222']);

    // 400 error does NOT rotate across pool
    usedKeys.length = 0;
    behavior = () => '400';
    await assert.rejects(() => orch.generate(mkReq('r8')), (e) => e.code === 'MODEL_UNSUPPORTED');
    assert.equal(usedKeys.length, 1);

    // 503 marks temporarily_unavailable (NOT invalid!)
    behavior = () => '503';
    await assert.rejects(() => orch.generate(mkReq('r9')), (e) => e.code === 'PROVIDER_UNAVAILABLE');
    assert.equal(cfgStore.getCredentialMeta(c3.id).healthState, 'temporarily_unavailable');

    // Disable remaining key -> NO_ELIGIBLE_CREDENTIAL
    await cfgStore.setCredentialEnabled(c2.id, false);
    await cfgStore.setCredentialEnabled(c3.id, false);
    await assert.rejects(() => orch.generate(mkReq('r10')), (e) => e.code === 'NO_ELIGIBLE_CREDENTIAL');
  });

  it('supports HTTP batch preview/import (mixed valid/invalid), vault lock gate & SSRF rejection without leaking keys', async () => {
    const logs = [];
    const logger = createLogger({ scope: 'test', writer: (l) => logs.push(l) });
    const app = await createAppServer({ host: '127.0.0.1', port: 0, dataDir: tempDir }, { logger, kdfOverride: { N: 16384 } });
    server = app.server;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    await jsonReq(port, 'POST', '/api/vault/create', { masterSecret: 'm41-http-master-secret' });

    const batchText = [
      'Groq #1 | gsk_httpBatchGroq111111',
      'Anthropic | sk-ant-httpBatchAnt222222',
      'Invalid line without pipe',
      'MysteryAI | mys_nope333333'
    ].join('\n');

    const prev = await jsonReq(port, 'POST', '/api/vault/credentials/batch/preview', { text: batchText });
    assert.equal(prev.status, 200);
    assert.deepEqual(prev.json.preview.counts, { valid: 2, invalid: 1, duplicateInBatch: 0, duplicateExisting: 0, unsupported: 1 });
    assert.equal(prev.text.includes('gsk_httpBatchGroq111111'), false);

    const imp = await jsonReq(port, 'POST', '/api/vault/credentials/batch/import', { text: batchText });
    assert.equal(imp.status, 201);
    assert.equal(imp.json.imported.length, 2);
    assert.equal(imp.text.includes('sk-ant-httpBatchAnt222222'), false);

    // SSRF custom endpoint rejected
    const badEp = await jsonReq(port, 'PUT', '/api/providers/openai_compatible/config', { baseUrl: 'http://127.0.0.1:8080/v1' });
    assert.equal(badEp.status, 400);

    // Vault locked blocks batch import
    await jsonReq(port, 'POST', '/api/vault/lock', {});
    const lockedImp = await jsonReq(port, 'POST', '/api/vault/credentials/batch/import', { text: 'Groq | gsk_lockedTest999999' });
    assert.equal(lockedImp.status, 423);

    // Logs never leak any raw key
    const allLogs = logs.join('\n');
    assert.equal(allLogs.includes('gsk_httpBatchGroq111111'), false);
    assert.equal(allLogs.includes('sk-ant-httpBatchAnt222222'), false);
  });
});
