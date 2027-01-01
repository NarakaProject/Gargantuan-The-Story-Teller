import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createAppServer } from '../../server/index.js';

async function startServer(dataDir) {
  const app = await createAppServer({ host: '127.0.0.1', port: 0, dataDir }, { kdfOverride: { N: 16384 } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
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
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  return { app, req, close: () => new Promise((r) => app.server.close(r)) };
}

describe('M5.1 — Story Session Engine, Frozen Baselines, Recovery & Restart', () => {
  const dirs = [];
  let active = null;
  afterEach(async () => {
    if (active) {
      await active.close();
      active = null;
    }
    while (dirs.length > 0) {
      await fs.rm(dirs.pop(), { recursive: true, force: true });
    }
  });

  it('creates isolated sessions from SessionInitDraft, survives pack deletion & restart, and recovers state from turns.jsonl', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m51-'));
    dirs.push(dir);
    active = await startServer(dir);

    // Reject unapproved character without explicit legacy confirmation
    const charRes = await active.req('POST', '/api/characters/the-lantern-quay', {
      displayName: 'Elias Ward',
      role: 'Inspector'
    });
    assert.equal(charRes.status, 201);
    const rejected = await active.req('POST', '/api/sessions', {
      packId: 'the-lantern-quay',
      characterId: charRes.data.character.id
    });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.error.code, 'APPROVAL_REQUIRED');

    // Approve manual integration -> create SessionInitDraft -> create Session A
    const intg = (await active.req('POST', '/api/characters/the-lantern-quay/integrations/manual', {
      characterId: charRes.data.character.id,
      language: 'en',
      output: {
        startingPosition: 'Lantern Pier',
        narrativeRelationship: 'Arrives with ferry ledger query',
        initialSituation: 'Fog covers the quay.',
        immediateContext: 'Marta locks the door.'
      }
    })).data.integration;

    await active.req('POST', `/api/characters/the-lantern-quay/integrations/${intg.id}/decision`, {
      decision: 'approved'
    });

    const draft = (await active.req('POST', '/api/characters/the-lantern-quay/session-draft', {
      characterId: charRes.data.character.id,
      approvedIntegrationId: intg.id,
      language: 'en'
    })).data.draft;

    const sessA = await active.req('POST', '/api/sessions', {
      packId: 'the-lantern-quay',
      draftId: draft.draftId,
      title: 'Story A — Harbor Night'
    });
    assert.equal(sessA.status, 201);
    const sessAId = sessA.data.session.sessionId;
    assert.equal(sessA.data.session.frozenCharacter.displayName, 'Elias Ward');
    assert.equal(sessA.data.session.frozenIntegration.output.startingPosition, 'Lantern Pier');
    assert.equal(sessA.data.state.currentLocation, 'Lantern Pier');

    // Create independent Session B from legacy baseline
    const sessB = await active.req('POST', '/api/sessions', {
      packId: 'the-lantern-quay',
      characterId: 'marta-brennan',
      confirmLegacyBaseline: true,
      title: 'Story B — Quaymaster'
    });
    assert.equal(sessB.status, 201);
    const sessBId = sessB.data.session.sessionId;

    // Delete original Narrative Pack -> Session A & B baselines remain intact!
    const delPack = await active.req('DELETE', '/api/narratives/the-lantern-quay?confirm=true');
    assert.equal(delPack.status, 200);

    // Simulate an interrupted write where turns.jsonl advanced past state.json
    await active.app.sessionsStore.appendTurn(sessAId, {
      recordType: 'turn',
      turnId: 'turn_recovered_1',
      mode: 'do',
      playerInput: 'Walk into the office.',
      narration: 'The cedar door creaks open.',
      appliedStateDelta: { currentLocation: 'Quaymaster’s Office', addObjectives: ['Inspect the weather slips'] }
    });

    // Restart server cleanly
    await active.close();
    active = await startServer(dir);

    const listRes = await active.req('GET', '/api/sessions');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.sessions.length, 2);

    const loadedA = await active.req('GET', `/api/sessions/${sessAId}`);
    assert.equal(loadedA.status, 200);
    assert.equal(loadedA.data.recovered, true);
    assert.equal(loadedA.data.state.currentLocation, 'Quaymaster’s Office');
    assert.deepEqual(loadedA.data.state.activeObjectives, ['Inspect the weather slips']);
    assert.equal(loadedA.data.turns.length, 1);

    // Session B is strictly isolated (untouched!)
    const loadedB = await active.req('GET', `/api/sessions/${sessBId}`);
    assert.equal(loadedB.data.state.currentLocation, 'Lantern Pier');
    assert.equal(loadedB.data.turns.length, 0);

    // Explicit manual state correction & archive status
    const upd = await active.req('PATCH', `/api/sessions/${sessAId}`, {
      status: 'archived',
      stateCorrection: { timelineLabel: 'Dusk, Day 1' },
      correctionReason: 'Player noted time.'
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.data.metadata.status, 'archived');
    assert.equal(upd.data.state.timelineLabel, 'Dusk, Day 1');
    assert.equal(upd.data.state.manualCorrections.length, 1);
  });
});
