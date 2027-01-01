import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { discoverCharacterCandidates } from '../../characters/discovery.js';
import { resolveIdentityGroups } from '../../characters/identity-resolver.js';
import { parseDocumentRaw } from '../../narratives/document-parser.js';
import { createLogger } from '../../security/redactor.js';
import { createAppServer } from '../../server/index.js';

function rawRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: { Host: `127.0.0.1:${port}`, ...headers }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function jsonReq(port, method, reqPath, payload) {
  return rawRequest({
    port,
    method,
    path: reqPath,
    headers: payload !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: payload !== undefined ? JSON.stringify(payload) : undefined
  });
}

function makeFakeAdapter(handler) {
  return {
    providerId: 'groq',
    displayName: 'Groq Fake',
    capabilities: { structuredJson: true, systemRole: true, temperature: true, maxOutputTokens: true, streaming: false, modelDiscovery: true },
    seedModels: [{ id: 'llama-3.3-70b-versatile', displayName: 'Llama', source: 'seed' }],
    listModels: async () => [{ id: 'llama-3.3-70b-versatile', displayName: 'Llama', source: 'live' }],
    healthCheck: async () => ({ ok: true, status: 'ready', latencyMs: 5, errorCode: null }),
    generate: handler
  };
}

let tempDir;
let server;
let port;
let app;

async function boot(dataDir, deps = {}) {
  const logs = [];
  const logger = createLogger({ scope: 'test', writer: (line) => logs.push(line) });
  const created = await createAppServer(
    { host: '127.0.0.1', port: 0, dataDir },
    { logger, kdfOverride: { N: 16384 }, ...deps }
  );
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  return { server: created.server, port: created.server.address().port, app: created, logs };
}

async function importPack(p, id = 'alpine-m4', overview = 'Quiet ridge station.') {
  const pack = {
    schemaVersion: '1.1.0',
    id,
    metadata: { title: `Pack ${id}`, version: '1.0.0', language: 'en' },
    world: { overview },
    characters: [{ id: 'elen', name: 'Elen Ward', role: 'Observer', relationships: [], knowledge: { knows: [], doesNotKnow: [] } }],
    style: { tone: 'quiet' },
    opening: { scenario: 'Evening mist.' }
  };
  await jsonReq(p, 'POST', '/api/narratives/import/confirm', {
    format: 'json',
    content: JSON.stringify(pack),
    confirmed: true,
    replaceExisting: true
  });
  return id;
}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m4-int-'));
});

afterEach(async () => {
  if (server) {
    await new Promise((r) => server.close(r));
    server = null;
  }
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('M4 HTTP integration — Vault, Providers, Two-Phase Lock, L-01, M-01..M-05 & F1..F6', () => {
  it('verifies F2 single source of truth, restart persistence, delete active cred & secret-free logs/responses', async () => {
    const fakeAdapters = new Map([['groq', makeFakeAdapter(async () => ({}))]]);
    const booted = await boot(tempDir, { providerAdapters: fakeAdapters });
    server = booted.server;
    port = booted.port;
    const logs = booted.logs;

    const secret = 'm4-vault-master-secret-123';
    const groqKey = 'gsk_superSecretIntegrationKey7890';
    const groqKey2 = 'gsk_backupIntegrationKey4321';

    assert.equal((await jsonReq(port, 'POST', '/api/vault/create', { masterSecret: secret })).status, 201);
    const c1 = (await jsonReq(port, 'POST', '/api/vault/credentials', { providerId: 'groq', label: 'Key 1', apiKey: groqKey })).json.credential;
    const c2 = (await jsonReq(port, 'POST', '/api/vault/credentials', { providerId: 'groq', label: 'Key 2', apiKey: groqKey2 })).json.credential;

    const setActive = await jsonReq(port, 'PUT', '/api/providers/groq/active-credential', { credentialId: c1.id });
    assert.equal(setActive.status, 200);

    // Health test succeeds server-side without returning key
    const health = await jsonReq(port, 'POST', '/api/providers/groq/test', {});
    assert.equal(health.status, 200);
    assert.equal(health.json.result.ok, true);
    assert.equal(health.text.includes(groqKey), false);

    // Restart preserves activeCredentialId from providers.json (F2)
    await new Promise((r) => server.close(r));
    const booted2 = await boot(tempDir, { providerAdapters: fakeAdapters });
    server = booted2.server;
    port = booted2.port;
    assert.equal((await jsonReq(port, 'POST', '/api/vault/unlock', { masterSecret: secret })).status, 200);
    const provAfter = await jsonReq(port, 'GET', '/api/providers');
    assert.equal(provAfter.json.providers.find((p) => p.providerId === 'groq').config.activeCredentialId, c1.id);

    // Deleting inactive key preserves active selection
    assert.equal((await jsonReq(port, 'DELETE', `/api/vault/credentials/${c2.id}?confirm=true`)).status, 200);
    assert.equal((await jsonReq(port, 'GET', '/api/providers')).json.providers.find((p) => p.providerId === 'groq').config.activeCredentialId, c1.id);

    // Deleting active key clears activeCredentialId cleanly
    assert.equal((await jsonReq(port, 'DELETE', `/api/vault/credentials/${c1.id}?confirm=true`)).status, 200);
    assert.equal((await jsonReq(port, 'GET', '/api/providers')).json.providers.find((p) => p.providerId === 'groq').config.activeCredentialId, null);

    // Logs never contain raw key or master secret
    const joinedLogs = logs.join('\n');
    assert.equal(joinedLogs.includes(groqKey), false);
    assert.equal(joinedLogs.includes(secret), false);
  });

  it('enforces M-02 server-owned lineage, M-03 lock release during provider call, L-01 approved-parent preservation, M-01 stale SessionInitDraft & concurrent revision conflict', async () => {
    let callCount = 0;
    let enteredProvider;
    let releaseProvider;
    let slowMode = false;

    const fakeGroq = makeFakeAdapter(async ({ requestId, modelId }) => {
      callCount += 1;
      if (slowMode) {
        enteredProvider();
        await releaseProvider;
      }
      return {
        requestId,
        providerId: 'groq',
        modelId,
        rawText: JSON.stringify({
          startingPosition: `Position #${callCount}`,
          narrativeRelationship: 'Station liaison',
          initialSituation: 'Fog drifts by.',
          immediateContext: 'Bell rings.'
        }),
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        latencyMs: 5,
        generatedAt: new Date().toISOString()
      };
    });

    const booted = await boot(tempDir, { providerAdapters: new Map([['groq', fakeGroq]]) });
    server = booted.server;
    port = booted.port;
    app = booted.app;

    const packId = await importPack(port);
    await jsonReq(port, 'POST', '/api/vault/create', { masterSecret: 'strong-secret-for-m4-tests' });
    const cred = (await jsonReq(port, 'POST', '/api/vault/credentials', { providerId: 'groq', label: 'G', apiKey: 'gsk_fakeGenKey999999' })).json.credential;
    await jsonReq(port, 'PUT', '/api/providers/groq/active-credential', { credentialId: cred.id });

    // M-02: Spoofed client lineage ignored
    const gen1 = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/generate`, {
      characterId: 'elen',
      chainId: 'spoofed-chain',
      parentIntegrationId: 'spoofed-parent',
      revision: 99
    });
    assert.equal(gen1.status, 201);
    const r1 = gen1.json.integration;
    assert.equal(r1.chainId, r1.id);
    assert.equal(r1.parentIntegrationId, null);
    assert.equal(r1.revision, 1);
    assert.equal(r1.origin, 'generated');
    assert.equal(r1.epistemicStatus, 'unresolved');
    assert.equal(r1.state, 'pending_review');

    // Approve r1
    assert.equal((await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${r1.id}/decision`, { decision: 'approved' })).status, 200);

    // M-03: Pack read & mutation succeed while slow provider call runs!
    let resolveEntered;
    let resolveRelease;
    enteredProvider = () => resolveEntered();
    const enteredP = new Promise((r) => { resolveEntered = r; });
    releaseProvider = new Promise((r) => { resolveRelease = r; });
    slowMode = true;

    const slowRevPromise = jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${r1.id}/revise`, {
      revisionReason: 'Refine opening'
    });
    await enteredP;

    // Concurrent pack read must NOT block on pack lock!
    const concurrentList = await jsonReq(port, 'GET', `/api/characters/${packId}/integrations`);
    assert.equal(concurrentList.status, 200);
    // Lock count for pack must be 0 during network call
    assert.equal(app.charactersStore.lockCoordinator.activeCount(), 0);

    resolveRelease();
    slowMode = false;
    const rev2 = await slowRevPromise;
    assert.equal(rev2.status, 201);
    const r2 = rev2.json.integration;

    // L-01: Approved parent r1 STILL approved while r2 is pending_review!
    assert.equal(rev2.json.previous.state, 'approved');

    // Concurrent revision against approved r1 rejected with 409 REVISION_CONFLICT (one pending per chain)
    const dupRev = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${r1.id}/revise`, { revisionReason: 'Competing' });
    assert.equal(dupRev.status, 409);
    assert.equal(dupRev.json.error.code, 'REVISION_CONFLICT');

    // Rejecting r2 leaves r1 approved
    assert.equal((await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${r2.id}/decision`, { decision: 'rejected' })).status, 200);
    const afterReject = (await jsonReq(port, 'GET', `/api/characters/${packId}/integrations`)).json.integrations;
    assert.equal(afterReject.find((i) => i.id === r1.id).state, 'approved');

    // Create new r3, approve r3 -> atomically supersedes r1!
    const rev3 = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${r1.id}/revise`, { revisionReason: 'Round 3' });
    assert.equal(rev3.status, 201);
    const r3 = rev3.json.integration;
    assert.equal((await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${r3.id}/decision`, { decision: 'approved' })).status, 200);
    const afterApprove = (await jsonReq(port, 'GET', `/api/characters/${packId}/integrations`)).json.integrations;
    assert.equal(afterApprove.find((i) => i.id === r1.id).state, 'superseded');
    assert.equal(afterApprove.find((i) => i.id === r3.id).state, 'approved');

    // M-01: Edit pack after approval -> createSessionDraft MUST reject with 409 STALE_CANON_SNAPSHOT!
    await importPack(port, packId, 'Changed world overview after approval.');
    const staleDraft = await jsonReq(port, 'POST', `/api/characters/${packId}/session-draft`, {
      characterId: 'elen',
      approvedIntegrationId: r3.id
    });
    assert.equal(staleDraft.status, 409);
    assert.equal(staleDraft.json.error.code, 'STALE_CANON_SNAPSHOT');
  });

  it('verifies F5 stable candidate IDs across earlier text & doc reordering + F3 partial deletion cleanup', async () => {
    const mkDoc = (id, order, text) => {
      const parsed = parseDocumentRaw(Buffer.from(text, 'utf8'), { sourceFormat: 'markdown', filename: `${id}.md` });
      return {
        id,
        title: id,
        titleSource: 'user',
        role: 'notes',
        order,
        sourceFormat: 'markdown',
        filename: `${id}.md`,
        rawStorage: { revision: 1, filename: `${id}.r1.raw`, byteLength: parsed.byteLength, sha256: parsed.sha256, encoding: 'utf-8', hasBom: false, hasTrailingNewline: parsed.hasTrailingNewline },
        blocks: parsed.blocks,
        sections: parsed.sections,
        headingCandidates: [],
        relationships: [],
        ambiguities: [],
        warnings: [],
        committedAt: '2026-01-01T00:00:00.000Z'
      };
    };

    const docA = mkDoc('doc-a', 0, '## Characters\n\n### Lukas Berg\nRole: Lineman\n');
    const pack1 = { id: 'p', schemaVersion: '1.1.0', characters: [], documents: [docA] };
    const id1 = discoverCharacterCandidates(pack1, [])[0].candidateId;

    // Insert unrelated doc before docA and add earlier lines before Characters
    const docPre = mkDoc('doc-pre', 0, '# Intro\n\nSome preamble.\n');
    const docAMoved = mkDoc('doc-a', 1, 'Intro line 1.\n\nIntro line 2.\n\n## Characters\n\n### Lukas Berg\nRole: Lineman\n');
    const pack2 = { id: 'p', schemaVersion: '1.1.0', characters: [], documents: [docPre, docAMoved] };
    const id2 = discoverCharacterCandidates(pack2, [])[0].candidateId;
    assert.equal(id2, id1);

    // Stale resolution flagged needs_review when doc deleted
    const res = resolveIdentityGroups([], [{ action: 'keep_separate', candidateIds: [id1, 'missing-2'], confirmedByUser: true }]);
    assert.equal(res.staleResolutions.length, 1);
    assert.equal(res.staleResolutions[0].status, 'needs_review');

    // F3: Partial deletion retry + abandoned .tmp orphan cleanup
    const booted = await boot(tempDir);
    server = booted.server;
    port = booted.port;
    const p1 = await importPack(port, 'keep-me');
    const p2 = await importPack(port, 'delete-me');
    await jsonReq(port, 'POST', `/api/characters/${p1}`, { displayName: 'Keeper' });
    await jsonReq(port, 'POST', `/api/characters/${p2}`, { displayName: 'Temp Char' });
    await fs.writeFile(path.join(tempDir, 'characters', '.abandoned.123.tmp'), '{}', 'utf8');

    // Simulate pack JSON deleted while char file lingered (partial deletion)
    await fs.unlink(path.join(tempDir, 'narratives', `${p2}.json`));
    const report = await booted.app.charactersStore.reconcileOrphans();
    assert.ok(report.orphansRemoved >= 2);
    // Unrelated pack untouched
    const keepList = await jsonReq(port, 'GET', `/api/characters/${p1}`);
    assert.equal(keepList.json.characters.length, 1);
    // Repeated cleanup is safe
    const repeat = await booted.app.charactersStore.cleanupForDeletedPack(p2);
    assert.deepEqual(repeat, []);
  });
});
