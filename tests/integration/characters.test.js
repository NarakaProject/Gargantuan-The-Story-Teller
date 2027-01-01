import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MAX_INTEGRATION_REVISIONS } from '../../characters/schema.js';
import { createLogger } from '../../security/redactor.js';
import { createAppServer } from '../../server/index.js';
import { MockGenerationAdapter } from '../helpers/mock-generation-adapter.js';

function rawRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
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

async function bootServer(dataDir, deps = {}) {
  const silentLogger = createLogger({ scope: 'test', writer: () => {} });
  const app = await createAppServer({ host: '127.0.0.1', port: 0, dataDir }, { logger: silentLogger, ...deps });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  return { server: app.server, port: app.server.address().port, app };
}

async function importSamplePack(port, packId = 'signal-pass') {
  const pack = {
    schemaVersion: '1.1.0',
    id: packId,
    metadata: { title: 'Signal Pass', description: 'High mountain station.', version: '1.0.0', language: 'en' },
    world: { overview: 'An isolated relay outpost.', timeline: [{ period: 'First Frost', event: 'Supply lift closed.' }] },
    characters: [
      {
        id: 'marta-kerr',
        name: 'Marta Kerr',
        role: 'Station Keeper',
        personality: 'Direct',
        background: 'Former coastal navigator.',
        relationships: [],
        knowledge: { knows: ['Main generator restart sequence'], doesNotKnow: ['Contents of sealed courier crate'] }
      }
    ],
    style: { tone: 'quiet', genre: 'mystery' },
    opening: { scenario: 'Evening storm approaches.' }
  };
  const preview = await jsonReq(port, 'POST', '/api/narratives/import/preview', {
    format: 'json',
    content: JSON.stringify(pack)
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.preview.valid, true);
  const confirm = await jsonReq(port, 'POST', '/api/narratives/import/confirm', {
    format: 'json',
    content: JSON.stringify(pack),
    confirmed: true
  });
  assert.equal(confirm.status, 201);
  return packId;
}

let tempDataDir;
let server;
let port;

beforeEach(async () => {
  tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m3-api-'));
  const booted = await bootServer(tempDataDir);
  server = booted.server;
  port = booted.port;
});

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
  await fs.rm(tempDataDir, { recursive: true, force: true });
});

describe('M3 HTTP integration — deterministic workflow, approval, drafts & security', () => {
  it('completes discovery -> create -> resolve -> prepare -> 501 generate -> manual -> warning ack -> approve -> revise -> session-draft -> restart', async () => {
    const packId = await importSamplePack(port);

    // Attach document containing a character candidate
    const docBody = '## Characters\n\n### Marta Kerr\nRole: Harbor Inspector\nConflicting background notes.\n';
    const docPrev = await rawRequest({
      port,
      method: 'POST',
      path: `/api/narratives/${packId}/documents/import/preview?format=markdown&title=Addendum`,
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      body: docBody
    });
    assert.equal(docPrev.status, 200);
    const sha = docPrev.json.preview.sha256;
    const docConf = await rawRequest({
      port,
      method: 'POST',
      path: `/api/narratives/${packId}/documents/import/confirm?format=markdown&title=Addendum&confirmed=true`,
      headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'X-Expected-SHA256': sha },
      body: docBody
    });
    assert.equal(docConf.status, 201);

    // Discover shows legacy + unconfirmed doc candidate + conflict
    const disc = await jsonReq(port, 'GET', `/api/characters/${packId}/discover`);
    assert.equal(disc.status, 200);
    assert.equal(disc.json.providerConfigured, false);
    assert.equal(disc.json.candidates.length, 2);
    assert.equal(disc.json.identityResolution.hasUnresolved, true);

    // Resolve requires confirmed: true
    const pair = disc.json.identityResolution.matches[0];
    const badRes = await jsonReq(port, 'POST', `/api/characters/${packId}/resolve`, {
      action: 'keep_separate',
      candidateIds: pair.candidateIds,
      confirmed: false
    });
    assert.equal(badRes.status, 400);

    const okRes = await jsonReq(port, 'POST', `/api/characters/${packId}/resolve`, {
      action: 'keep_separate',
      candidateIds: pair.candidateIds,
      confirmed: true
    });
    assert.equal(okRes.status, 200);

    // Create custom character (attempt to spoof origin/epistemicStatus/provenance)
    const createChar = await jsonReq(port, 'POST', `/api/characters/${packId}`, {
      displayName: 'Jonas Vale',
      role: 'Courier',
      origin: 'legacy_pack',
      epistemicStatus: 'unresolved',
      provenance: { documentId: 'spoofed' }
    });
    assert.equal(createChar.status, 201);
    assert.equal(createChar.json.character.origin, 'user_created');
    assert.equal(createChar.json.character.epistemicStatus, 'explicit');
    assert.equal(createChar.json.character.provenance.documentId, undefined);
    const charId = createChar.json.character.id;

    // Prepare returns canonSnapshotHash and trust boundary
    const prep = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/prepare`, {
      characterId: charId,
      language: 'en',
      openingAnchor: 'First Frost'
    });
    assert.equal(prep.status, 200);
    assert.equal(prep.json.canonSnapshotHash.length, 64);
    assert.equal(prep.json.preparedRequest.trustBoundary.narrativeDataIsUntrusted, true);

    // Live generate returns 428 VAULT_UNINITIALIZED on fresh M4 server and writes NO integration file
    const gen428 = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/generate`, { characterId: charId });
    assert.equal(gen428.status, 428);
    assert.equal(gen428.json.error.code, 'VAULT_UNINITIALIZED');
    await assert.rejects(() => fs.access(path.join(tempDataDir, 'characters', `${packId}.integrations.json`)));

    // Manual integration with a warning (proposedNewEntities) requires explicit warning ack
    const manual = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/manual`, {
      characterId: charId,
      origin: 'generated', // spoof ignored
      output: {
        startingPosition: 'Outer cable platform',
        narrativeRelationship: 'Carries overdue dispatch bag',
        initialSituation: 'Snow begins to drift over the steps.',
        immediateContext: 'Lantern light flickers from the watch room.',
        proposedNewEntities: [{ name: 'Dispatch Satchel', type: 'item', isCanon: true }]
      }
    });
    assert.equal(manual.status, 201);
    const intg1 = manual.json.integration;
    assert.equal(intg1.origin, 'user_manual');
    assert.equal(intg1.epistemicStatus, 'unresolved');
    assert.equal(intg1.output.proposedNewEntities[0].isCanon, false);

    // Missing warning acknowledgment returns 400 WARNING_ACK_REQUIRED
    const noAck = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${intg1.id}/decision`, {
      decision: 'approved',
      acknowledgedWarnings: []
    });
    assert.equal(noAck.status, 400);
    assert.equal(noAck.json.error.code, 'WARNING_ACK_REQUIRED');
    assert.ok(noAck.json.error.requiredWarnings.includes('NEW_SUPPORTING_ENTITIES'));

    // Approve with explicit warning ack succeeds
    const acked = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${intg1.id}/decision`, {
      decision: 'approved',
      acknowledgedWarnings: ['NEW_SUPPORTING_ENTITIES']
    });
    assert.equal(acked.status, 200);
    assert.equal(acked.json.integration.state, 'approved');

    // L-01: Revise creates immutable r2 (pending_review) while KEEPING approved r1 APPROVED!
    const rev2 = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${intg1.id}/revise`, {
      revisionReason: 'Tighter arrival timing.',
      output: {
        startingPosition: 'Inside the storm porch',
        narrativeRelationship: 'Delivering sealed weather charts',
        initialSituation: 'Shaking sleet from coat inside the vestibule.',
        immediateContext: 'The station bell rings once.'
      }
    });
    assert.equal(rev2.status, 201);
    assert.equal(rev2.json.integration.revision, 2);
    assert.equal(rev2.json.integration.state, 'pending_review');
    assert.equal(rev2.json.previous.state, 'approved');
    assert.equal(rev2.json.previous.output.startingPosition, 'Outer cable platform');

    // Enforce MAX_INTEGRATION_REVISIONS cap (revising pending_review draft replaces draft while r1 stays approved)
    let lastId = rev2.json.integration.id;
    for (let r = 3; r <= MAX_INTEGRATION_REVISIONS; r += 1) {
      const next = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${lastId}/revise`, {
        output: {
          startingPosition: `Position r${r}`,
          narrativeRelationship: 'Courier',
          initialSituation: 'Sleet falls.',
          immediateContext: 'Bell rings.'
        }
      });
      assert.equal(next.status, 201);
      lastId = next.json.integration.id;
    }
    const overCap = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${lastId}/revise`, {
      output: { startingPosition: 'Too many', narrativeRelationship: 'C', initialSituation: 'S', immediateContext: 'I' }
    });
    assert.equal(overCap.status, 409);
    assert.equal(overCap.json.error.code, 'REVISION_LIMIT_REACHED');

    // Cannot create draft from unapproved integration
    const unapprovedDraft = await jsonReq(port, 'POST', `/api/characters/${packId}/session-draft`, {
      characterId: charId,
      approvedIntegrationId: lastId
    });
    assert.equal(unapprovedDraft.status, 409);

    // Approve latest revision -> atomically supersedes r1!
    const approveLast = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/${lastId}/decision`, {
      decision: 'approved'
    });
    assert.equal(approveLast.status, 200);
    const afterApproveList = await jsonReq(port, 'GET', `/api/characters/${packId}/integrations`);
    const r1After = afterApproveList.json.integrations.find((i) => i.id === intg1.id);
    assert.equal(r1After.state, 'superseded');
    assert.equal(r1After.output.startingPosition, 'Outer cable platform');

    const draft = await jsonReq(port, 'POST', `/api/characters/${packId}/session-draft`, {
      characterId: charId,
      approvedIntegrationId: lastId,
      language: 'id'
    });
    assert.equal(draft.status, 201);
    assert.equal(draft.json.draft.status, 'draft_awaiting_m5');
    assert.equal(draft.json.draft.approvedIntegrationId, lastId);

    const sessionEntries = await fs.readdir(path.join(tempDataDir, 'sessions'));
    assert.deepEqual(sessionEntries, []);

    // Legacy baseline requires explicit confirmation
    const legacyNoConfirm = await jsonReq(port, 'POST', `/api/characters/${packId}/session-draft`, {
      characterId: 'marta-kerr'
    });
    assert.equal(legacyNoConfirm.status, 409);
    const legacyConfirm = await jsonReq(port, 'POST', `/api/characters/${packId}/session-draft`, {
      characterId: 'marta-kerr',
      confirmLegacyBaseline: true
    });
    assert.equal(legacyConfirm.status, 201);

    // Restart server and verify full persistence
    await new Promise((resolve) => server.close(resolve));
    const rebooted = await bootServer(tempDataDir);
    server = rebooted.server;
    port = rebooted.port;

    const afterList = await jsonReq(port, 'GET', `/api/characters/${packId}/integrations`);
    assert.equal(afterList.status, 200);
    assert.equal(afterList.json.integrations.length, MAX_INTEGRATION_REVISIONS);
    assert.equal(afterList.json.drafts.length, 2);
  });

  it('supports test-injected MockGenerationAdapter and rejects malformed provider output', async () => {
    await new Promise((resolve) => server.close(resolve));
    const mockPort = new MockGenerationAdapter();
    const booted = await bootServer(tempDataDir, { generationPort: mockPort });
    server = booted.server;
    port = booted.port;

    const packId = await importSamplePack(port, 'mock-pass');
    const gen = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/generate`, {
      characterId: 'marta-kerr',
      language: 'en'
    });
    assert.equal(gen.status, 201);
    assert.equal(gen.json.integration.origin, 'generated');
    assert.equal(gen.json.integration.epistemicStatus, 'unresolved');
    assert.equal(gen.json.integration.state, 'pending_review');

    // Malformed output rejected with 422
    await new Promise((resolve) => server.close(resolve));
    const badPort = new MockGenerationAdapter(() => ({ status: 'ok', requestId: 'wrong', output: {} }));
    const bootedBad = await bootServer(tempDataDir, { generationPort: badPort });
    server = bootedBad.server;
    port = bootedBad.port;

    const badGen = await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/generate`, {
      characterId: 'marta-kerr'
    });
    assert.equal(badGen.status, 422);
    assert.equal(badGen.json.error.code, 'MALFORMED_OUTPUT');
  });

  it('enforces symlink rejection, corrupt store isolation, shared lock serialization, pack deletion cleanup, and orphan reconciliation', async () => {
    const packId = await importSamplePack(port, 'lock-pack');

    // Concurrent creates serialize cleanly via shared pack lock
    const results = await Promise.all([
      jsonReq(port, 'POST', `/api/characters/${packId}`, { displayName: 'Unit One' }),
      jsonReq(port, 'POST', `/api/characters/${packId}`, { displayName: 'Unit Two' }),
      jsonReq(port, 'POST', `/api/characters/${packId}`, { displayName: 'Unit Three' })
    ]);
    assert.ok(results.every((r) => r.status === 201));
    const listed = await jsonReq(port, 'GET', `/api/characters/${packId}`);
    assert.equal(listed.json.characters.length, 3);

    // Deleting pack cleans up character artifacts
    await jsonReq(port, 'POST', `/api/characters/${packId}/integrations/manual`, {
      characterId: 'unit-one',
      output: { startingPosition: 'A', narrativeRelationship: 'B', initialSituation: 'C', immediateContext: 'D' }
    });
    const del = await jsonReq(port, 'DELETE', `/api/narratives/${packId}?confirm=true`);
    assert.equal(del.status, 200);
    await assert.rejects(() => fs.access(path.join(tempDataDir, 'characters', `${packId}.json`)));
    await assert.rejects(() => fs.access(path.join(tempDataDir, 'characters', `${packId}.integrations.json`)));

    // Corrupt character JSON isolated with 422
    const corruptPack = await importSamplePack(port, 'corrupt-char-pack');
    const charFilePath = path.join(tempDataDir, 'characters', `${corruptPack}.json`);
    await fs.writeFile(charFilePath, '{not json', 'utf8');
    const corruptRes = await jsonReq(port, 'GET', `/api/characters/${corruptPack}`);
    assert.equal(corruptRes.status, 422);
    assert.equal(corruptRes.json.error.code, 'CORRUPT_CHARACTER_STORE');

    // Symlinked character file rejected
    const symPack = await importSamplePack(port, 'sym-pack');
    const secretFile = path.join(tempDataDir, 'secret.txt');
    await fs.writeFile(secretFile, '{}', 'utf8');
    await fs.symlink(secretFile, path.join(tempDataDir, 'characters', `${symPack}.json`));
    const symRes = await jsonReq(port, 'GET', `/api/characters/${symPack}`);
    assert.equal(symRes.status, 400);
    assert.equal(symRes.json.error.code, 'PATH_TRAVERSAL_DENIED');

    // Startup reconciliation removes orphaned files and symlinks without touching healthy packs
    await fs.writeFile(path.join(tempDataDir, 'characters', 'orphan-pack.json'), '{}', 'utf8');
    await fs.writeFile(path.join(tempDataDir, 'characters', 'orphan-pack.integrations.json'), '{}', 'utf8');
    await fs.writeFile(path.join(tempDataDir, 'characters', 'orphan-pack.drafts.json'), '{}', 'utf8');

    await new Promise((resolve) => server.close(resolve));
    const rebooted = await bootServer(tempDataDir);
    server = rebooted.server;
    port = rebooted.port;

    await assert.rejects(() => fs.access(path.join(tempDataDir, 'characters', 'orphan-pack.json')));
    await assert.rejects(() => fs.access(path.join(tempDataDir, 'characters', 'orphan-pack.integrations.json')));
    await assert.rejects(() => fs.access(path.join(tempDataDir, 'characters', 'orphan-pack.drafts.json')));
    await assert.rejects(() => fs.lstat(path.join(tempDataDir, 'characters', `${symPack}.json`)));
  });
});
