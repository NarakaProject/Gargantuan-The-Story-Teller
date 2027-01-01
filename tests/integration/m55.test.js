import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createAppServer } from '../../server/index.js';
import { appendJsonl } from '../../storage/jsonl.js';
import { writeJsonAtomic } from '../../storage/atomic.js';

function makeOllamaResp(content) {
  return new Response(Buffer.from(JSON.stringify({
    done: true,
    done_reason: 'stop',
    message: { role: 'assistant', content },
    prompt_eval_count: 25,
    eval_count: 30
  }), 'utf8'), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('M5.5 Integration — Crash Recovery, Summary Invalidation, Concurrency & Legacy Compatibility', () => {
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

  async function bootServer(dir, handler) {
    const mockOllama = createOllamaAdapter({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const text = await handler(body.messages, init.signal);
        return makeOllamaResp(text);
      }
    });
    const app = await createAppServer(
      { host: '127.0.0.1', port: 0, dataDir: dir },
      { kdfOverride: { N: 16384 }, providerAdapters: new Map([['ollama', mockOllama]]) }
    );
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const req = async (method, urlPath, body, rawEmpty = false) => {
      const headers = { Host: `127.0.0.1:${port}`, Origin: baseUrl };
      if (body !== undefined && !rawEmpty) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        ...(body !== undefined && !rawEmpty ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    return { app, req, close: () => new Promise((r) => app.server.close(r)) };
  }

  async function createStartedSession(req, customOpening = 'Fog curls across the wooden pier.', charName = 'Elena Vance') {
    await req('PUT', '/api/providers/ollama/config', {
      enabled: true,
      makeActive: true,
      baseUrl: 'http://localhost:11434',
      modelId: 'story-local:q4'
    });
    const charRes = await req('POST', '/api/characters/the-lantern-quay', { displayName: charName, role: 'Clerk' });
    assert.equal(charRes.status, 201, `char create failed: ${JSON.stringify(charRes.data)}`);
    const charId = charRes.data.character.id;
    const intgRes = await req('POST', '/api/characters/the-lantern-quay/integrations/manual', {
      characterId: charId,
      language: 'en',
      output: {
        startingPosition: 'Lantern Pier',
        narrativeRelationship: 'Checks arriving manifests with Marta',
        initialSituation: 'Dusk settles over Alderhaven.',
        immediateContext: 'Harbor bell chimes.'
      }
    });
    const intgId = intgRes.data.integration.id;
    await req('POST', `/api/characters/the-lantern-quay/integrations/${intgId}/decision`, { decision: 'approved' });
    const sessRes = await req('POST', '/api/sessions', { packId: 'the-lantern-quay', characterId: charId, approvedIntegrationId: intgId });
    const sessionId = sessRes.data.session.sessionId;
    await req('POST', `/api/sessions/${sessionId}/opening`, { customOpening });
    return sessionId;
  }

  it('survives the full crash-recovery interruption matrix deterministically', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m55-crash-'));
    dirs.push(dir);
    let replyObj = { narration: 'Initial harbor turn.', locationUpdate: 'North Pier', stateDelta: { setFlags: { gate_open: true } } };
    active = await bootServer(dir, async () => JSON.stringify(replyObj));
    const sessionId = await createStartedSession(active.req);
    const t1 = (await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Open the pier gate.' })).data;
    const origTurnId = t1.turn.turnId;
    const sessionDir = path.join(dir, 'sessions', sessionId);
    const turnsPath = path.join(sessionDir, 'turns.jsonl');
    const statePath = path.join(sessionDir, 'state.json');
    const metaPath = path.join(sessionDir, 'metadata.json');

    const snapshotState = await fs.readFile(statePath, 'utf8');
    const snapshotMeta = await fs.readFile(metaPath, 'utf8');
    const snapshotTurns = await fs.readFile(turnsPath, 'utf8');

    // Point 2: crash AFTER regen_intent appended (before replacement)
    await appendJsonl(turnsPath, { recordType: 'regen_intent', targetTurnId: origTurnId, idempotencyKey: 'rk_crash_2' });
    const rec2 = await active.app.sessionsStore.loadAndReconcile(sessionId);
    assert.equal(rec2.activeTurns[rec2.activeTurns.length - 1].turnId, origTurnId);
    assert.equal(rec2.state.currentLocation, 'North Pier');
    assert.equal(rec2.state.storyFlags.gate_open, true);

    // Point 5: crash AFTER replacement turn (`replacesTurnId`) appended, BEFORE turn_superseded / state.json / metadata.json
    await fs.writeFile(turnsPath, snapshotTurns, 'utf8');
    await fs.writeFile(statePath, snapshotState, 'utf8');
    await fs.writeFile(metaPath, snapshotMeta, 'utf8');
    await appendJsonl(turnsPath, {
      schemaVersion: '1.0.0',
      recordType: 'turn',
      turnId: 'turn_repl_5',
      idempotencyKey: 'rk_crash_5',
      replacesTurnId: origTurnId,
      mode: 'do',
      playerInput: 'Open the pier gate.',
      narration: 'The gate sticks shut.',
      dialogue: [],
      appliedStateDelta: { currentLocation: 'South Dock', setFlags: { gate_stuck: true } }
    });
    const rec5 = await active.app.sessionsStore.loadAndReconcile(sessionId);
    assert.equal(rec5.recovered, true);
    assert.equal(rec5.activeTurns.length, 2);
    assert.equal(rec5.activeTurns[1].turnId, 'turn_repl_5');
    assert.equal(rec5.state.currentLocation, 'South Dock');
    assert.equal(rec5.state.storyFlags.gate_open, undefined);
    assert.equal(rec5.state.storyFlags.gate_stuck, true);
    assert.equal(rec5.metadata.activeLastTurnId, 'turn_repl_5');

    // Point 6: crash AFTER turn_superseded appended, BEFORE state.json / metadata.json
    await fs.writeFile(statePath, snapshotState, 'utf8');
    await fs.writeFile(metaPath, snapshotMeta, 'utf8');
    await appendJsonl(turnsPath, {
      recordType: 'turn_superseded',
      supersededTurnId: origTurnId,
      replacementTurnId: 'turn_repl_5'
    });
    const rec6 = await active.app.sessionsStore.loadAndReconcile(sessionId);
    assert.equal(rec6.activeTurns.length, 2);
    assert.equal(rec6.state.currentLocation, 'South Dock');
    assert.equal(rec6.state.storyFlags.gate_open, undefined);
    assert.equal(rec6.state.storyFlags.gate_stuck, true);

    // Point 7: crash AFTER state.json updated, BEFORE metadata.json updated
    await fs.writeFile(metaPath, snapshotMeta, 'utf8');
    const rec7 = await active.app.sessionsStore.loadAndReconcile(sessionId);
    assert.equal(rec7.metadata.lastSeq, rec7.lastSeq);
    assert.equal(rec7.metadata.activeLastTurnId, 'turn_repl_5');
    assert.equal(rec7.metadata.turnCount, 2);

    // Point 8: already consistent -> zero recovery needed
    const rec8 = await active.app.sessionsStore.loadAndReconcile(sessionId);
    assert.equal(rec8.recovered, false);
  });

  it('invalidates continuity summaries covering a regenerated turn, preserves unaffected summaries, and rebuilds cleanly', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m55-sum-'));
    dirs.push(dir);
    let reply = '';
    const seenUserPrompts = [];
    active = await bootServer(dir, async (messages) => {
      seenUserPrompts.push(messages[1].content);
      return reply;
    });
    const sessionId = await createStartedSession(active.req);

    // Turn 1 & Turn 2
    reply = JSON.stringify({ narration: 'Marta shares a brass token.', stateDelta: { setFlags: { got_token: true } } });
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Greet Marta.' });
    reply = JSON.stringify({ narration: 'The red flare fires across the bay.', locationUpdate: 'Beacon Wharf', stateDelta: { setFlags: { red_flare: true } } });
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Watch the bay.' });

    // Summarize Turn 1 ONLY (keepRecentTurns: 2 leaves Turn 2 outside summary coverage)
    reply = JSON.stringify({ rollingSummary: 'Safe summary: Marta gave a brass token.' });
    const safeSum = await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 2 });
    assert.equal(safeSum.data.skipped, false);

    // Regenerate Turn 2 (OUTSIDE safe summary coverage) -> safe summary MUST remain valid!
    reply = JSON.stringify({ narration: 'The bay remains quiet.', locationUpdate: 'Quiet Wharf', stateDelta: { setFlags: { bay_quiet: true } } });
    const regenOutside = await active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, {});
    assert.equal(regenOutside.status, 201);
    assert.deepEqual(regenOutside.data.invalidatedSummaryIds, []);
    const afterOutside = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(afterOutside.summaries.length, 1);

    // Now summarize ALL active turns including Turn 2' (keepRecentTurns: 0)
    reply = JSON.stringify({ rollingSummary: 'OBSOLETE_FLARE_FACT: Quiet Wharf stayed still.' });
    const coverAll = await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 });
    assert.equal(coverAll.data.skipped, false);

    // Regenerate Turn 2' -> summary covering Turn 2' MUST be invalidated!
    reply = JSON.stringify({ narration: 'A blue lantern drifts toward Lantern Pier.', locationUpdate: 'East Jetty', stateDelta: { setFlags: { blue_lantern: true } } });
    const regenInside = await active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, {});
    assert.equal(regenInside.status, 201);
    assert.ok(regenInside.data.invalidatedSummaryIds.includes(coverAll.data.summary.summaryId));

    // Next turn prompt MUST NOT contain OBSOLETE_FLARE_FACT!
    reply = JSON.stringify({ narration: 'Elena watches the drifting lantern.' });
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Step closer to the jetty.' });
    const lastTurnPrompt = seenUserPrompts[seenUserPrompts.length - 1];
    assert.ok(!lastTurnPrompt.includes('OBSOLETE_FLARE_FACT'));

    // Restart server & verify invalidation persists across restart
    await active.close();
    active = await bootServer(dir, async () => JSON.stringify({ rollingSummary: 'Fresh rebuilt summary covering blue lantern.' }));
    const afterRestart = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.ok(!afterRestart.summaries.some((s) => s.rollingSummary.includes('OBSOLETE_FLARE_FACT')));
    assert.equal(afterRestart.invalidatedSummariesCount, 1);

    // Rebuild summary cleanly
    const rebuilt = await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 });
    assert.equal(rebuilt.data.skipped, false);
    assert.ok(rebuilt.data.summary.rollingSummary.includes('blue lantern'));
  });

  it('enforces concurrency, idempotency, stale expectedLastSeq, mid-flight archive rejection, and manual correction replay', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m55-conc-'));
    dirs.push(dir);
    let releaseDelay = null;
    let delayEnabled = false;
    active = await bootServer(dir, async () => {
      if (delayEnabled) {
        await new Promise((r) => { releaseDelay = r; });
      }
      return JSON.stringify({ narration: 'Concurrent outcome.', stateDelta: { setFlags: { ok: true } } });
    });
    const sessionId = await createStartedSession(active.req);

    // Apply a manual state correction (persisted as state_correction in turns.jsonl!)
    await active.req('PATCH', `/api/sessions/${sessionId}`, {
      stateCorrection: { timelineLabel: 'Manual Day 2' },
      correctionReason: 'Time skip'
    });

    const t1 = (await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Check cargo.' })).data;
    // Duplicate regen with same idempotencyKey returns 200 deduplicated
    const r1 = await active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, { idempotencyKey: 'same_regen_key' });
    assert.equal(r1.status, 201);
    const r2 = await active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, { idempotencyKey: 'same_regen_key' });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.deduplicated, true);
    assert.equal(r2.data.turn.turnId, r1.data.turn.turnId);
    // Manual correction MUST survive regeneration!
    assert.equal(r1.data.state.timelineLabel, 'Manual Day 2');

    // Stale expectedLastSeq rejected
    const stale = await active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, { expectedLastSeq: t1.metadata.lastSeq - 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.code, 'SEQUENCE_CONFLICT');

    // Archive mid-flight rejects commit cleanly
    delayEnabled = true;
    const inflight = active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, {});
    await new Promise((r) => setTimeout(r, 40));
    await active.req('PATCH', `/api/sessions/${sessionId}`, { status: 'archived' });
    releaseDelay?.();
    const archRes = await inflight;
    assert.equal(archRes.status, 409);
    assert.equal(archRes.data.error.code, 'SESSION_ARCHIVED');

    // Reopen & run concurrent regen vs turn (one wins, one gets 409 SEQUENCE_CONFLICT)
    delayEnabled = false;
    await active.req('PATCH', `/api/sessions/${sessionId}`, { status: 'active' });
    const [raceA, raceB] = await Promise.all([
      active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, {}),
      active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'say', input: 'Wait!' })
    ]);
    const statuses = [raceA.status, raceB.status].sort();
    assert.equal(statuses[0], 201);
    assert.equal(statuses[1], 409);
  });

  it('loads and repairs a pre-M5.5 legacy session cleanly without data loss', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m55-legacy-'));
    dirs.push(dir);
    active = await bootServer(dir, async () => JSON.stringify({ narration: 'Fresh post-migration turn.' }));
    const sessionId = await createStartedSession(active.req);
    const sessionDir = path.join(dir, 'sessions', sessionId);

    // Rewrite metadata/state/turns/summaries into pre-M5.5 shape (no historyRevision, old turn_superseded + polluted state)
    const base = JSON.parse(await fs.readFile(path.join(sessionDir, 'session.json'), 'utf8'));
    const legacyMeta = {
      schemaVersion: '1.0.0',
      sessionId,
      title: 'Legacy Session',
      status: 'active',
      openingGenerated: true,
      autoSummarize: false,
      autoSummarizeInterval: 12,
      turnCount: 2,
      lastSeq: 4,
      lastSummarizedSeq: 2,
      createdAt: base.createdAt,
      updatedAt: base.createdAt
    };
    const legacyPollutedState = {
      schemaVersion: '1.0.0',
      sessionId,
      turnCount: 2,
      lastSeq: 4,
      currentScene: 'Polluted old scene',
      currentLocation: 'Ghost Wharf',
      presentCharacters: ['Elena Vance'],
      knownCharacters: ['Elena Vance'],
      relationships: [],
      importantWorldFacts: [],
      storyFlags: { legacy_bad_flag: true },
      unresolvedEvents: [],
      timelineLabel: '',
      activeObjectives: [],
      characterKnowledgeDelta: [],
      temporaryConditions: [],
      manualCorrections: [],
      updatedAt: base.createdAt
    };
    const turnsPath = path.join(sessionDir, 'turns.jsonl');
    const sumsPath = path.join(sessionDir, 'summaries.jsonl');
    await fs.writeFile(turnsPath, '', 'utf8');
    await appendJsonl(turnsPath, { seq: 1, recordType: 'turn', turnId: 'lt1', mode: 'opening', narration: 'Opening.', appliedStateDelta: {} });
    await appendJsonl(turnsPath, { seq: 2, recordType: 'turn', turnId: 'lt2', mode: 'do', narration: 'Old v1.', appliedStateDelta: { currentLocation: 'Ghost Wharf', setFlags: { legacy_bad_flag: true } } });
    await appendJsonl(turnsPath, { seq: 3, recordType: 'turn_superseded', supersededTurnId: 'lt2', reason: 'legacy regen' });
    await appendJsonl(turnsPath, { seq: 4, recordType: 'turn', turnId: 'lt2b', regeneratedFromTurnId: 'lt2', mode: 'do', narration: 'Clean v2.', appliedStateDelta: { currentLocation: 'Harbor Gate', setFlags: { clean_v2: true } } });

    await fs.writeFile(sumsPath, '', 'utf8');
    await appendJsonl(sumsPath, { seq: 1, summaryId: 'ls1', coveredSeqRange: { startSeq: 1, endSeq: 2, turnCount: 2 }, rollingSummary: 'OLD_LEGACY_STALE' });

    await writeJsonAtomic(path.join(sessionDir, 'metadata.json'), legacyMeta, { mode: 0o600 });
    await writeJsonAtomic(path.join(sessionDir, 'state.json'), legacyPollutedState, { mode: 0o600 });

    const loaded = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(loaded.recovered, true);
    assert.equal(loaded.state.currentLocation, 'Harbor Gate');
    assert.equal(loaded.state.storyFlags.legacy_bad_flag, undefined);
    assert.equal(loaded.state.storyFlags.clean_v2, true);
    assert.equal(loaded.summaries.length, 0); // legacy summary covering superseded seq 2 invalidated!
    assert.equal(loaded.invalidatedSummariesCount, 1);

    // Session continues cleanly after migration
    const next = await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Continue.' });
    assert.equal(next.status, 201);
  });

  it('M5.5.1 Matrix A & H: persists dependsOnSummaryIds chain A -> B -> C, invalidates transitively, excludes from prompt & survives idempotent restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m551-chain-'));
    dirs.push(dir);
    let reply = '';
    const seenPrompts = [];
    active = await bootServer(dir, async (messages) => {
      seenPrompts.push(messages[1].content);
      return reply;
    });
    const sessionId = await createStartedSession(active.req);

    // Build turns 2, 3, 4 (opening is seq 1)
    reply = JSON.stringify({ narration: 'Turn 2 harbor event.' });
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Act 2.' });
    reply = JSON.stringify({ narration: 'Turn 3 dock clue.' });
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Act 3.' });
    reply = JSON.stringify({ narration: 'Turn 4 final signal.' });
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Act 4.' });

    // Summary A (dependsOn: [])
    reply = JSON.stringify({ rollingSummary: 'CHAIN_MARKER_A: opening and act 2.' });
    const sA = (await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 2 })).data.summary;
    assert.deepEqual(sA.provenance.dependsOnSummaryIds, []);

    // Summary B (dependsOn: [A])
    reply = JSON.stringify({ rollingSummary: 'CHAIN_MARKER_B: act 3 builds on A.' });
    const sB = (await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 1 })).data.summary;
    assert.deepEqual(sB.provenance.dependsOnSummaryIds, [sA.summaryId]);

    // Summary C (dependsOn: [B])
    reply = JSON.stringify({ rollingSummary: 'CHAIN_MARKER_C: act 4 builds on B.' });
    const sC = (await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 })).data.summary;
    assert.deepEqual(sC.provenance.dependsOnSummaryIds, [sB.summaryId]);

    // Invalidate turn covered by A (append replacement for seq 1 in turns.jsonl, simulating earlier turn invalidation)
    const sessionDir = path.join(dir, 'sessions', sessionId);
    const turnsPath = path.join(sessionDir, 'turns.jsonl');
    const sumsPath = path.join(sessionDir, 'summaries.jsonl');
    const rawTurnsBefore = await active.app.sessionsStore.readTurns(sessionId);
    const openingTurn = rawTurnsBefore.records.find((r) => r.seq === 1);
    await appendJsonl(turnsPath, {
      schemaVersion: '1.0.0',
      recordType: 'turn',
      turnId: 'turn_opening_replaced',
      replacesTurnId: openingTurn.turnId,
      mode: 'opening',
      playerInput: '',
      narration: 'Revised opening.',
      dialogue: [],
      appliedStateDelta: {}
    });

    const sumsCountBefore = (await active.app.sessionsStore.readSummaries(sessionId)).records.length;

    // Restart fresh server & verify A, B, C are ALL invalid, lastSummarizedSeq = 0, and NO duplicate invalidation records appended
    await active.close();
    active = await bootServer(dir, async (messages) => {
      seenPrompts.push(messages[1].content);
      return JSON.stringify({ narration: 'Post-invalidation turn.' });
    });

    const reloaded = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(reloaded.summaries.length, 0);
    assert.equal(reloaded.invalidatedSummariesCount, 3);
    assert.equal(reloaded.metadata.lastSummarizedSeq, 0);

    // Next narrative prompt MUST NOT contain A, B, or C!
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Continue onward.' });
    const latestPrompt = seenPrompts[seenPrompts.length - 1];
    assert.ok(!latestPrompt.includes('CHAIN_MARKER_A'));
    assert.ok(!latestPrompt.includes('CHAIN_MARKER_B'));
    assert.ok(!latestPrompt.includes('CHAIN_MARKER_C'));

    // Reconciling repeatedly MUST be idempotent (no duplicate markers appended to summaries.jsonl)
    await active.app.sessionsStore.loadAndReconcile(sessionId);
    await active.app.sessionsStore.loadAndReconcile(sessionId);
    const sumsCountAfter = (await active.app.sessionsStore.readSummaries(sessionId)).records.length;
    assert.equal(sumsCountAfter, sumsCountBefore);

    // Original A, B, C records remain preserved in append-only summaries.jsonl
    const rawSumLines = await fs.readFile(sumsPath, 'utf8');
    assert.ok(rawSumLines.includes('CHAIN_MARKER_A'));
    assert.ok(rawSumLines.includes('CHAIN_MARKER_B'));
    assert.ok(rawSumLines.includes('CHAIN_MARKER_C'));
  });

  it('M5.5.1 Matrix F & G: rejects stale summarization snapshots (409), handles concurrent summarize races, failure, cancellation & retry', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m551-stale-'));
    dirs.push(dir);
    let gate = null;
    let holdSummarize = false;
    let failSummarize = false;

    active = await bootServer(dir, async (messages, signal) => {
      const isSummary = (messages[0]?.content || '').includes('continuity archivist');
      if (isSummary && failSummarize) {
        failSummarize = false;
        throw new TypeError('temporary provider outage');
      }
      if (isSummary && holdSummarize) {
        await new Promise((resolve, reject) => {
          gate = resolve;
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return JSON.stringify(isSummary ? { rollingSummary: 'STALE_OR_CONCURRENT_SUMMARY' } : { narration: 'Concurrent turn.' });
    });

    const sessionId = await createStartedSession(active.req);
    const sessionB = await createStartedSession(active.req, 'Rain taps the lantern glass.', 'Devon Park');
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Turn 2.' });
    await active.req('POST', `/api/sessions/${sessionB}/turns`, { mode: 'do', input: 'Session B Turn 2.' });

    // 1. Stale snapshot due to concurrent turn advancing historyRevision
    holdSummarize = true;
    const staleReq = active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 });
    await new Promise((r) => setTimeout(r, 40));
    await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Turn 3 advances revision.' });
    const release1 = gate;
    gate = null;
    holdSummarize = false;
    release1?.();
    const staleRes = await staleReq;
    assert.equal(staleRes.status, 409);
    assert.equal(staleRes.data.error.code, 'SUMMARY_SNAPSHOT_STALE');

    const afterStale = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(afterStale.summaries.length, 0);
    assert.equal(afterStale.metadata.lastSummarizedSeq, 0);

    // 2. Provider failure while snapshot is current leaves summaries untouched
    failSummarize = true;
    const failRes = await active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 });
    assert.ok(failRes.status >= 500);
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.summaries.length, 0);

    // 3. Client cancellation releases lock cleanly without committing
    const ac = new AbortController();
    holdSummarize = true;
    const cancelProm = active.app.sessionsService.summarize(sessionId, { keepRecentTurns: 0, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 40));
    ac.abort();
    await assert.rejects(() => cancelProm);
    holdSummarize = false;
    gate = null;

    // 4. Concurrent double summarize on SAME session: 1 wins (201), 1 rejects (409 SUMMARY_SNAPSHOT_STALE)
    const [raceA, raceB] = await Promise.all([
      active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 }),
      active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 })
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort();
    assert.deepEqual(raceStatuses, [201, 409]);

    // 5. Independent sessions can summarize concurrently without blocking each other
    const [indepA, indepB] = await Promise.all([
      active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Turn 4.' })
        .then(() => active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 })),
      active.req('POST', `/api/sessions/${sessionB}/summarize`, { keepRecentTurns: 0 })
    ]);
    assert.equal(indepA.status, 201);
    assert.equal(indepB.status, 201);

    // 6. Summary invalidation during in-flight summarization rejects commit
    holdSummarize = true;
    const invReq = active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Turn 5.' })
      .then(() => active.req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 }));
    await new Promise((r) => setTimeout(r, 60));
    const releaseInv = gate;
    gate = null;
    holdSummarize = false;
    await active.req('POST', `/api/sessions/${sessionId}/turns/regenerate`, {});
    releaseInv?.();
    const invRes = await invReq;
    assert.equal(invRes.status, 409);
    assert.equal(invRes.data.error.code, 'SUMMARY_SNAPSHOT_STALE');
  });
});
