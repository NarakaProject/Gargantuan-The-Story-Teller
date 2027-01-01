import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createAppServer } from '../../server/index.js';

function makeNdjsonStream(chunks, { delayMs = 0, signal = null, failAfterChunk = -1, gate = null } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      try {
        for (let i = 0; i < chunks.length; i += 1) {
          if (signal?.aborted) {
            controller.error(new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (gate && i === 1) {
            await gate(signal);
          }
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          if (failAfterChunk === i) {
            controller.enqueue(enc.encode('{"error":"upstream failed"}\n'));
            controller.close();
            return;
          }
          controller.enqueue(enc.encode(`${JSON.stringify(chunks[i])}\n`));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    }
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
}

function splitJsonChunks(obj, pieceLen = 12) {
  const raw = JSON.stringify(obj);
  const out = [];
  for (let i = 0; i < raw.length; i += pieceLen) {
    out.push({ message: { content: raw.slice(i, i + pieceLen) }, done: false });
  }
  out.push({ message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 15 });
  return out;
}

async function readSseResponse(res) {
  const text = await res.text();
  const events = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    events.push({ event, data: data ? JSON.parse(data) : {} });
  }
  return events;
}

describe('M6.2–M6.3 Integration — SSE Streaming Sessions, All Modes, Cancel, Races & Recovery', () => {
  const dirs = [];
  let active = null;
  afterEach(async () => {
    if (active) {
      await active.close();
      active = null;
    }
    while (dirs.length > 0) await fs.rm(dirs.pop(), { recursive: true, force: true });
  });

  async function bootServer(dir, streamHandler) {
    const mockOllama = createOllamaAdapter({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.stream) {
          return streamHandler(body.messages, init.signal);
        }
        return new Response(JSON.stringify({
          done: true,
          done_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify({ narration: 'Non-stream response.' }) },
          prompt_eval_count: 5,
          eval_count: 5
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const app = await createAppServer(
      { host: '127.0.0.1', port: 0, dataDir: dir },
      { kdfOverride: { N: 16384 }, providerAdapters: new Map([['ollama', mockOllama]]) }
    );
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const req = async (method, urlPath, body) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: { Host: `127.0.0.1:${port}`, Origin: baseUrl, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, headers: res.headers, res, data: res.headers.get('content-type')?.includes('json') ? await res.json().catch(() => ({})) : null };
    };
    const sse = async (urlPath, body, signal) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers: { Host: `127.0.0.1:${port}`, Origin: baseUrl, Accept: 'text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
      });
      return { status: res.status, headers: res.headers, events: res.ok ? await readSseResponse(res) : null, error: !res.ok ? await res.json().catch(() => ({})) : null };
    };
    return { app, req, sse, close: () => new Promise((r) => app.server.close(r)) };
  }

  async function createSession(req, charName = 'Nora Lin') {
    await req('PUT', '/api/providers/ollama/config', {
      enabled: true,
      makeActive: true,
      baseUrl: 'http://localhost:11434',
      modelId: 'stream-local:q4'
    });
    const charId = (await req('POST', '/api/characters/the-lantern-quay', { displayName: charName, role: 'Courier' })).data.character.id;
    const intgId = (await req('POST', '/api/characters/the-lantern-quay/integrations/manual', {
      characterId: charId,
      language: 'en',
      output: { startingPosition: 'Lantern Pier', narrativeRelationship: 'Works with Marta', initialSituation: 'Dusk settles.', immediateContext: 'Bell tolls.' }
    })).data.integration.id;
    await req('POST', `/api/characters/the-lantern-quay/integrations/${intgId}/decision`, { decision: 'approved' });
    return (await req('POST', '/api/sessions', { packId: 'the-lantern-quay', characterId: charId, approvedIntegrationId: intgId })).data.session.sessionId;
  }

  it('streams opening + SAY/DO/EVENT/FREEFORM, verifies no raw JSON leaks, preserves idempotency, non-streaming compat & restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m6-e2e-'));
    dirs.push(dir);
    let currentObj = { narration: 'Harbor fog curls over Lantern Pier.', locationUpdate: 'Lantern Pier', stateDelta: { setFlags: { fog: true } } };
    active = await bootServer(dir, async (_m, signal) => makeNdjsonStream(splitJsonChunks(currentObj, 10), { signal }));

    const sessionId = await createSession(active.req);

    // 1. Streamed opening scene
    const open = await active.sse(`/api/sessions/${sessionId}/opening/stream`, {});
    assert.equal(open.status, 200);
    assert.ok(open.headers.get('content-type').includes('text/event-stream'));
    const openDelta = open.events.filter((e) => e.event === 'text_delta').map((e) => e.data.text).join('');
    assert.equal(openDelta, 'Harbor fog curls over Lantern Pier.');
    assert.ok(!openDelta.includes('stateDelta'));
    assert.ok(open.events.some((e) => e.event === 'generation_started' && e.data.deliveryMode === 'stream'));
    assert.ok(open.events.some((e) => e.event === 'generation_completed' && e.data.turn.mode === 'opening'));

    // 2–5. SAY, DO, EVENT, FREEFORM streamed turns
    for (const mode of ['say', 'do', 'event', 'freeform']) {
      currentObj = { narration: `Mode ${mode} reply.`, stateDelta: { setFlags: { [`flag_${mode}`]: true } } };
      const res = await active.sse(`/api/sessions/${sessionId}/turns/stream`, {
        mode,
        input: `Player ${mode} input.`,
        idempotencyKey: `idem_${mode}`
      });
      assert.equal(res.status, 200);
      assert.equal(res.events.filter((e) => e.event === 'text_delta').map((e) => e.data.text).join(''), `Mode ${mode} reply.`);
      const done = res.events.find((e) => e.event === 'generation_completed');
      assert.ok(done);
      assert.equal(done.data.turn.mode, mode);
    }

    // 10. Duplicate submission with same idempotencyKey deduplicates without adding turn
    const dup = await active.sse(`/api/sessions/${sessionId}/turns/stream`, {
      mode: 'do',
      input: 'Player do input.',
      idempotencyKey: 'idem_do'
    });
    assert.equal(dup.events.find((e) => e.event === 'generation_completed').data.deduplicated, true);
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 5);

    // 20. Existing non-streaming route remains fully compatible
    const nonStream = await active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Classic turn.' });
    assert.equal(nonStream.status, 201);
    assert.equal(nonStream.data.turn.narration, 'Non-stream response.');

    // 16. Restart preserves all committed streamed turns & state flags
    await active.close();
    active = await bootServer(dir, async () => makeNdjsonStream(splitJsonChunks(currentObj)));
    const reloaded = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(reloaded.totalTurns, 6);
    assert.equal(reloaded.state.storyFlags.flag_say, true);
    assert.equal(reloaded.state.storyFlags.flag_freeform, true);
  });

  it('handles mid-stream failure, cancellation/disconnect, archive mid-flight, stale race, and retry safely', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m6-err-'));
    dirs.push(dir);
    let failNow = false;
    let gateRelease = null;
    let holdGate = false;

    active = await bootServer(dir, async (_m, signal) => {
      if (failNow) {
        return makeNdjsonStream(splitJsonChunks({ narration: 'Partial before failure.' }), { failAfterChunk: 2, signal });
      }
      if (holdGate) {
        return makeNdjsonStream(splitJsonChunks({ narration: 'Held completion.' }, 14), {
          signal,
          gate: (sig) => new Promise((resolve, reject) => {
            gateRelease = resolve;
            sig?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          })
        });
      }
      return makeNdjsonStream(splitJsonChunks({ narration: 'Clean retry narration.', stateDelta: { setFlags: { retried: true } } }), { signal });
    });

    const sessionId = await createSession(active.req);
    await active.req('POST', `/api/sessions/${sessionId}/opening`, { customOpening: 'Opening scene.' });

    // 8. Mid-stream provider error emits generation_failed, commits ZERO turn & ZERO state delta
    failNow = true;
    const failed = await active.sse(`/api/sessions/${sessionId}/turns/stream`, { mode: 'do', input: 'Fail mid-stream.' });
    assert.ok(failed.events.some((e) => e.event === 'generation_failed'));
    assert.ok(!failed.events.some((e) => e.event === 'generation_completed'));
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 1);
    failNow = false;

    // 15. Retry succeeds cleanly after failure
    const retried = await active.sse(`/api/sessions/${sessionId}/turns/stream`, { mode: 'do', input: 'Retry now.' });
    assert.ok(retried.events.some((e) => e.event === 'generation_completed'));
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 2);

    // 7/9. Client disconnect/abort cancels upstream stream cleanly with zero partial commit
    holdGate = true;
    const ac = new AbortController();
    const cancelProm = active.sse(`/api/sessions/${sessionId}/turns/stream`, { mode: 'do', input: 'Cancel me.' }, ac.signal);
    await new Promise((r) => setTimeout(r, 40));
    ac.abort();
    await assert.rejects(() => cancelProm);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(active.app.providerOrchestrator.globalInFlight, 0);
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 2);

    // 12. Archive mid-flight rejects commit via generation_failed (SESSION_ARCHIVED)
    const archProm = active.sse(`/api/sessions/${sessionId}/turns/stream`, { mode: 'do', input: 'Archive race.' });
    await new Promise((r) => setTimeout(r, 40));
    await active.req('PATCH', `/api/sessions/${sessionId}`, { status: 'archived' });
    const rel = gateRelease;
    gateRelease = null;
    holdGate = false;
    rel?.();
    const archRes = await archProm;
    assert.ok(archRes.events.some((e) => e.event === 'generation_failed' && e.data.code === 'SESSION_ARCHIVED'));
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 2);

    // 11/14. Concurrent stream vs non-stream turn: 1 commits, 1 rejects with SEQUENCE_CONFLICT
    await active.req('PATCH', `/api/sessions/${sessionId}`, { status: 'active' });
    const [rStream, rClassic] = await Promise.all([
      active.sse(`/api/sessions/${sessionId}/turns/stream`, { mode: 'do', input: 'Race A.' }),
      active.req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'say', input: 'Race B.' })
    ]);
    const streamOk = rStream.events.some((e) => e.event === 'generation_completed');
    const classicOk = rClassic.status === 201;
    assert.notEqual(streamOk, classicOk, 'exactly one concurrent turn should commit');
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 3);
  });

  it('M6.0.1: aborts commit deterministically when signal aborts while waiting for Phase 2 session lock (opening & turn)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m601-race-'));
    dirs.push(dir);
    let providerDoneResolve;
    let providerDone = new Promise((r) => { providerDoneResolve = r; });

    let nextFlag = 'ghost_open';
    active = await bootServer(dir, async (_m, signal) => {
      const res = makeNdjsonStream(splitJsonChunks({ narration: 'Should not commit after cancel.', stateDelta: { setFlags: { [nextFlag]: true } } }, 32), { signal });
      queueMicrotask(() => providerDoneResolve?.());
      return res;
    });
    const sessionId = await createSession(active.req);
    const store = active.app.sessionsStore;

    // 1. Opening race: hold lock, finish provider, abort BEFORE releasing lock
    let releaseLock;
    let lockAcquiredResolve;
    const lockAcquired = new Promise((r) => { lockAcquiredResolve = r; });
    const lockHolder = store.withSessionLock(sessionId, async () => {
      lockAcquiredResolve();
      await new Promise((r) => { releaseLock = r; });
    });
    await lockAcquired;

    // Wait briefly? No — call opening with lock already released for Phase 1, then acquire lock during provider!
    releaseLock();
    await lockHolder;

    let holdPhase2Lock = true;
    let releasePhase2;
    let phase2LockHeldResolve;
    const phase2LockHeld = new Promise((r) => { phase2LockHeldResolve = r; });
    const origExec = active.app.providerOrchestrator.executeStructuredStream.bind(active.app.providerOrchestrator);
    let lockTask = null;
    active.app.providerOrchestrator.executeStructuredStream = async (opts) => {
      const out = await origExec(opts);
      if (holdPhase2Lock) {
        holdPhase2Lock = false;
        lockTask = store.withSessionLock(sessionId, async () => {
          phase2LockHeldResolve();
          await new Promise((r) => { releasePhase2 = r; });
        });
        await phase2LockHeld;
      }
      return out;
    };

    const acOpen = new AbortController();
    const openProm = active.app.sessionsService.generateOpeningStream(sessionId, {}, { signal: acOpen.signal });
    await phase2LockHeld;
    acOpen.abort();
    releasePhase2();
    await lockTask;
    await assert.rejects(() => openProm, { code: 'REQUEST_CANCELLED' });

    const afterOpenCancel = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(afterOpenCancel.totalTurns, 0);
    assert.equal(afterOpenCancel.metadata.openingGenerated, false);
    assert.equal(afterOpenCancel.state.storyFlags.ghost_open, undefined);

    // 2. Normal opening succeeds when not cancelled
    nextFlag = 'real_opening';
    await active.app.sessionsService.generateOpeningStream(sessionId, {});
    assert.equal((await active.req('GET', `/api/sessions/${sessionId}`)).data.totalTurns, 1);

    // 3. Normal turn race: finish provider, hold Phase 2 lock, abort BEFORE releasing lock
    nextFlag = 'ghost_turn';
    holdPhase2Lock = true;
    let releaseTurnPhase2;
    let turnLockHeldResolve;
    const turnLockHeld = new Promise((r) => { turnLockHeldResolve = r; });
    let turnLockTask = null;
    active.app.providerOrchestrator.executeStructuredStream = async (opts) => {
      const out = await origExec(opts);
      if (holdPhase2Lock) {
        holdPhase2Lock = false;
        turnLockTask = store.withSessionLock(sessionId, async () => {
          turnLockHeldResolve();
          await new Promise((r) => { releaseTurnPhase2 = r; });
        });
        await turnLockHeld;
      }
      return out;
    };

    const acTurn = new AbortController();
    const turnProm = active.app.sessionsService.submitTurnStream(sessionId, { mode: 'do', input: 'Race turn.' }, { signal: acTurn.signal });
    await turnLockHeld;
    acTurn.abort();
    releaseTurnPhase2();
    await turnLockTask;
    await assert.rejects(() => turnProm, { code: 'REQUEST_CANCELLED' });

    const afterTurnCancel = await store.loadAndReconcile(sessionId);
    assert.equal(afterTurnCancel.activeTurns.length, 1);
    assert.equal(afterTurnCancel.state.storyFlags.ghost_turn, undefined);
    assert.equal(afterTurnCancel.state.storyFlags.real_opening, true);
    assert.equal(afterTurnCancel.metadata.historyRevision, 1);
    assert.equal(afterTurnCancel.recovered, false);

    // 4. Restore orchestrator & verify cancellation AFTER durable commit boundary leaves consistent session
    active.app.providerOrchestrator.executeStructuredStream = origExec;
    const acPost = new AbortController();
    const origAppend = store.appendTurn.bind(store);
    store.appendTurn = async (sid, rec) => {
      const saved = await origAppend(sid, rec);
      acPost.abort(); // abort AFTER durable turn append has completed
      return saved;
    };
    const postRes = await active.app.sessionsService.submitTurnStream(sessionId, { mode: 'do', input: 'Post-commit abort.' }, { signal: acPost.signal });
    assert.ok(postRes.turn.turnId);
    store.appendTurn = origAppend;
    const finalCheck = await store.loadAndReconcile(sessionId);
    assert.equal(finalCheck.activeTurns.length, 2);
    assert.equal(finalCheck.state.lastSeq, finalCheck.metadata.lastSeq);
    assert.equal(finalCheck.recovered, false);
    await providerDone;
  });

  it('M6.0.2: aborts deterministically when signal aborts DURING loadAndReconcile() (opening & turn)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m602-rec-'));
    dirs.push(dir);
    let nextFlag = 'ghost_open_reconcile';
    active = await bootServer(dir, async (_m, signal) =>
      makeNdjsonStream(splitJsonChunks({ narration: 'Cancelled during reconcile.', stateDelta: { setFlags: { [nextFlag]: true } } }, 32), { signal })
    );
    const sessionId = await createSession(active.req);
    const store = active.app.sessionsStore;
    const origLoad = store.loadAndReconcile.bind(store);

    // 1. Opening: abort strictly inside Phase 2 loadAndReconcile (AFTER initial Phase 2 check, BEFORE appendTurn)
    let reconcileCalls = 0;
    const acOpen = new AbortController();
    store.loadAndReconcile = async (sid) => {
      reconcileCalls += 1;
      const res = await origLoad(sid);
      // Call #1 is Phase 1; Call #2 is Phase 2
      if (reconcileCalls === 2) {
        acOpen.abort();
      }
      return res;
    };
    await assert.rejects(
      () => active.app.sessionsService.generateOpeningStream(sessionId, {}, { signal: acOpen.signal }),
      { code: 'REQUEST_CANCELLED' }
    );
    store.loadAndReconcile = origLoad;

    const afterOpen = await store.loadAndReconcile(sessionId);
    assert.equal(afterOpen.activeTurns.length, 0);
    assert.equal(afterOpen.metadata.openingGenerated, false);
    assert.equal(afterOpen.state.storyFlags.ghost_open_reconcile, undefined);
    assert.equal(afterOpen.metadata.historyRevision, 0);

    // 2. Normal opening commits cleanly
    nextFlag = 'committed_opening';
    await active.app.sessionsService.generateOpeningStream(sessionId, {});
    const afterRealOpen = await store.loadAndReconcile(sessionId);
    assert.equal(afterRealOpen.activeTurns.length, 1);
    assert.equal(afterRealOpen.state.storyFlags.committed_opening, true);

    // 3. Normal turn: abort strictly inside Phase 2 loadAndReconcile (AFTER initial Phase 2 check, BEFORE appendTurn)
    nextFlag = 'ghost_turn_reconcile';
    reconcileCalls = 0;
    const acTurn = new AbortController();
    store.loadAndReconcile = async (sid) => {
      reconcileCalls += 1;
      const res = await origLoad(sid);
      if (reconcileCalls === 2) {
        acTurn.abort();
      }
      return res;
    };
    await assert.rejects(
      () => active.app.sessionsService.submitTurnStream(sessionId, { mode: 'do', input: 'Cancel in reconcile.' }, { signal: acTurn.signal }),
      { code: 'REQUEST_CANCELLED' }
    );
    store.loadAndReconcile = origLoad;

    const afterTurn = await store.loadAndReconcile(sessionId);
    assert.equal(afterTurn.activeTurns.length, 1);
    assert.equal(afterTurn.state.storyFlags.ghost_turn_reconcile, undefined);
    assert.equal(afterTurn.state.storyFlags.committed_opening, true);
    assert.equal(afterTurn.metadata.historyRevision, 1);
    assert.equal(afterTurn.recovered, false);

    // 4. Final pre-append boundary: abort synchronously right after validation before appendTurn runs
    nextFlag = 'ghost_pre_append';
    const acPreAppend = new AbortController();
    const origValidate = active.app.sessionsService.sessionsStore.appendTurn.bind(store);
    let appendCalled = false;
    store.appendTurn = async (...args) => {
      appendCalled = true;
      return origValidate(...args);
    };
    // Trigger abort right before returning from Phase 2 loadAndReconcile (same window as validation -> append)
    reconcileCalls = 0;
    store.loadAndReconcile = async (sid) => {
      reconcileCalls += 1;
      const res = await origLoad(sid);
      if (reconcileCalls === 2) {
        queueMicrotask(() => acPreAppend.abort()); // Wait: still deterministic before append!
        acPreAppend.abort();
      }
      return res;
    };
    await assert.rejects(
      () => active.app.sessionsService.submitTurnStream(sessionId, { mode: 'say', input: 'Stop before append.' }, { signal: acPreAppend.signal }),
      { code: 'REQUEST_CANCELLED' }
    );
    assert.equal(appendCalled, false);
    store.loadAndReconcile = origLoad;
    store.appendTurn = origValidate;
  });
});
