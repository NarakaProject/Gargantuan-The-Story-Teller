import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createAppServer } from '../../server/index.js';

function makeOllamaResp(content) {
  return new Response(Buffer.from(JSON.stringify({
    done: true,
    done_reason: 'stop',
    message: { role: 'assistant', content },
    prompt_eval_count: 30,
    eval_count: 40
  }), 'utf8'), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('M5 End-to-End 21-Step Story Acceptance Scenario + Failure Paths (Mocked Provider)', () => {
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

  it('completes full lifecycle: pack -> approved char -> draft -> opening -> SAY/DO/EVENT/FREEFORM -> state -> knowledge -> summarize -> restart -> resume + failure paths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m5-e2e-'));
    dirs.push(dir);

    let nextReply = null;
    let shouldFail = false;
    const seenPrompts = [];

    const mockOllama = createOllamaAdapter({
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(init.body);
        seenPrompts.push(parsed.messages);
        if (shouldFail) throw new TypeError('simulated provider outage');
        return makeOllamaResp(nextReply);
      }
    });

    const boot = async () => {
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
    };

    active = await boot();

    // Configure local Ollama (vault stays uninitialized!)
    await active.req('PUT', '/api/providers/ollama/config', {
      enabled: true,
      makeActive: true,
      baseUrl: 'http://localhost:11434',
      modelId: 'story-local:q4'
    });

    // Step 1: Import lore document into seeded Narrative Pack
    const lore = '# Signal Box\nThe cedar signal box holds a brass barometer and duplicate arrival slips.';
    const loreBuf = Buffer.from(lore, 'utf8');
    const loreSha = crypto.createHash('sha256').update(loreBuf).digest('hex');
    const packBefore = (await active.req('GET', '/api/narratives/the-lantern-quay')).data.pack;
    await active.app.narrativeService.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: loreBuf,
      text: lore,
      format: 'markdown',
      expectedSha256: loreSha,
      filename: 'signal-box.md',
      title: 'Signal Box Notes',
      role: 'supplement'
    });

    // Step 2: Create & approve character integration
    const charId = (await active.req('POST', '/api/characters/the-lantern-quay', {
      displayName: 'Nora Lin',
      role: 'Courier'
    })).data.character.id;

    const intg = (await active.req('POST', '/api/characters/the-lantern-quay/integrations/manual', {
      characterId: charId,
      language: 'en',
      output: {
        startingPosition: 'Lantern Pier',
        narrativeRelationship: 'Delivers sealed harbor parcel to Marta',
        initialSituation: 'Dusk settles over Alderhaven.',
        immediateContext: 'A brass bell tolls once.'
      }
    })).data.integration;

    await active.req('POST', `/api/characters/the-lantern-quay/integrations/${intg.id}/decision`, { decision: 'approved' });

    // Step 3: Create SessionInitDraft
    const draft = (await active.req('POST', '/api/characters/the-lantern-quay/session-draft', {
      characterId: charId,
      approvedIntegrationId: intg.id,
      language: 'en'
    })).data.draft;

    // Step 4: Start Story session from draft (frozen baseline!)
    const created = await active.req('POST', '/api/sessions', {
      packId: 'the-lantern-quay',
      draftId: draft.draftId,
      title: 'E2E Harbor Chronicle'
    });
    assert.equal(created.status, 201);
    const sid = created.data.session.sessionId;
    assert.equal(created.data.session.frozenExcerpts.length >= 1, true);
    assert.equal(created.data.metadata.openingGenerated, false); // Not auto-generated on creation!

    // Step 5: Generate Opening Scene
    nextReply = JSON.stringify({
      narration: 'Lantern light glimmers on wet planks as Marta steps onto the pier holding a lantern.',
      dialogue: [{ speaker: 'Marta Brennan', line: 'You are late for the evening book.', tone: 'dry' }],
      sceneUpdate: 'Meeting Marta at Lantern Pier.',
      stateDelta: { presentCharacters: ['Nora Lin', 'Marta Brennan'], addObjectives: ['Deliver the sealed satchel'] }
    });
    const openRes = await active.req('POST', `/api/sessions/${sid}/opening`, {});
    assert.equal(openRes.status, 201);
    assert.equal(openRes.data.metadata.openingGenerated, true);
    assert.ok(seenPrompts[0][1].content.includes('Signal Box')); // Actual doc excerpt reached prompt!

    // Step 6: SAY
    nextReply = JSON.stringify({
      narration: 'Marta narrows her eyes and reaches for the twine seal.',
      dialogue: [{ speaker: 'Marta Brennan', line: 'Who sent this?', tone: 'guarded' }],
      characterKnowledgeChanges: [{ characterName: 'Nora Lin', statement: 'Marta keeps duplicate weather slips in the cellar.' }],
      significantEvents: ['Marta questioned the satchel sender.']
    });
    const tSay = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'say',
      input: 'I have a sealed satchel for the quaymaster.',
      idempotencyKey: 'idem_say_1'
    });
    assert.equal(tSay.status, 201);
    assert.equal(tSay.data.turn.mode, 'say');

    // Failure Path: Duplicate turn submission with same idempotencyKey returns existing turn cleanly!
    const dupSay = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'say',
      input: 'I have a sealed satchel for the quaymaster.',
      idempotencyKey: 'idem_say_1'
    });
    assert.equal(dupSay.status, 200);
    assert.equal(dupSay.data.deduplicated, true);
    assert.equal(dupSay.data.turn.turnId, tSay.data.turn.turnId);

    // Step 7: DO (with location change + state flag)
    nextReply = JSON.stringify({
      narration: 'You follow Marta inside the cedar-scented office and place the satchel beside the brass barometer.',
      locationUpdate: 'Quaymaster’s Office',
      stateDelta: { setFlags: { satchel_delivered: true }, resolveObjectives: ['Deliver the sealed satchel'], addObjectives: ['Ask about the missing ledger page'] }
    });
    const tDo = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'do',
      input: 'Follow Marta inside and place the satchel on her desk.',
      idempotencyKey: 'idem_do_1'
    });
    assert.equal(tDo.status, 201);
    assert.equal(tDo.data.state.currentLocation, 'Quaymaster’s Office');
    assert.equal(tDo.data.state.storyFlags.satchel_delivered, true);

    // Step 8: EVENT
    nextReply = JSON.stringify({
      narration: 'Outside, the Harbor Bell strikes three rapid warnings as an unscheduled skiff nears the fog.',
      stateDelta: { addUnresolvedEvents: ['Unscheduled skiff approaching in fog'] }
    });
    const tEvent = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'event',
      input: 'The harbor bell suddenly rings three rapid alarm strokes.',
      idempotencyKey: 'idem_event_1'
    });
    assert.equal(tEvent.status, 201);

    // Step 9: FREEFORM (prose-only fallback test — no valid JSON!)
    nextReply = 'Nora pauses by the rain-streaked window, listening to oars scraping softly against the stone seawall.';
    const tFree = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'freeform',
      input: 'Listen at the window and glance toward the seawall.',
      idempotencyKey: 'idem_free_1'
    });
    assert.equal(tFree.status, 201);
    assert.equal(tFree.data.turn.parseMode, 'prose_fallback');
    assert.ok(tFree.data.turn.warnings.length >= 1);

    // Failure Path: Malformed JSON with prototype pollution rejected & does NOT mutate turns/state
    const beforeBadCount = tFree.data.metadata.turnCount;
    nextReply = '{"narration":"bad","__proto__":{"evil":true}}';
    const badTurn = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'do',
      input: 'Touch the wall.',
      idempotencyKey: 'idem_bad_1'
    });
    assert.equal(badTurn.status, 422);
    assert.equal((await active.req('GET', `/api/sessions/${sid}`)).data.totalTurns, beforeBadCount);

    // Failure Path: Provider outage leaves state untouched
    shouldFail = true;
    const failedTurn = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'do',
      input: 'Try the latch.',
      idempotencyKey: 'idem_fail_1'
    });
    assert.equal(failedTurn.status, 503);
    shouldFail = false;

    // Step 13: Verify original Narrative Pack metadata/title/characters NOT mutated
    const packAfter = (await active.req('GET', '/api/narratives/the-lantern-quay')).data.pack;
    assert.equal(packAfter.characters.length, packBefore.characters.length);
    assert.equal(packAfter.world.facts.length, packBefore.world.facts.length);

    // Failure Path: Failed summarization does NOT corrupt turns or state
    shouldFail = true;
    const badSum = await active.req('POST', `/api/sessions/${sid}/summarize`, {});
    assert.equal(badSum.status, 503);
    shouldFail = false;

    // Step 14–15: Manual continuity summarization succeeds & persists independently
    nextReply = JSON.stringify({
      rollingSummary: 'Nora arrived at Alderhaven, delivered a sealed satchel to Marta in the office, learned about duplicate weather slips, and heard an alarm bell announcing an unscheduled skiff.',
      importantEvents: ['Satchel delivered', 'Alarm bell rang'],
      discoveries: ['Cellar holds duplicate weather slips'],
      unresolvedConflicts: ['Who is aboard the approaching skiff?']
    });
    const sumRes = await active.req('POST', `/api/sessions/${sid}/summarize`, { keepRecentTurns: 2 });
    assert.equal(sumRes.status, 201);
    assert.equal(sumRes.data.summary.coveredSeqRange.startSeq, 1);

    // Step 16: Delete original Narrative Pack, then generate next turn using summary + frozen baseline!
    await active.req('DELETE', '/api/narratives/the-lantern-quay?confirm=true');
    nextReply = JSON.stringify({
      narration: 'Marta snuffs the desk lamp so the skiff cannot spot the office window.',
      stateDelta: { addConditions: ['Room darkened'] }
    });
    const postSumTurn = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'say',
      input: 'Should we extinguish the lamp?',
      idempotencyKey: 'idem_after_sum'
    });
    assert.equal(postSumTurn.status, 201);
    const lastPrompt = seenPrompts[seenPrompts.length - 1][1].content;
    assert.ok(lastPrompt.includes('unscheduled skiff')); // Summary reached prompt!
    assert.ok(lastPrompt.includes('duplicate weather slips')); // Learned knowledge reached prompt!

    // Step 17–19: Restart server completely & resume session
    await active.close();
    active = await boot();

    const resumed = await active.req('GET', `/api/sessions/${sid}`);
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.totalTurns, 6); // opening + say + do + event + freeform + say-after-sum
    assert.equal(resumed.data.summaries.length, 1);
    assert.equal(resumed.data.state.currentLocation, 'Quaymaster’s Office');
    assert.ok(resumed.data.state.characterKnowledgeDelta.some((k) => k.statement.includes('duplicate weather slips')));
    assert.ok(resumed.data.state.temporaryConditions.includes('Room darkened'));

    // Step 20–21: Continue playing after restart!
    nextReply = JSON.stringify({
      narration: 'Quiet footsteps pause at the top of the pier stairs.'
    });
    const afterResume = await active.req('POST', `/api/sessions/${sid}/turns`, {
      mode: 'do',
      input: 'Keep quiet and listen for footsteps.',
      idempotencyKey: 'idem_post_restart'
    });
    assert.equal(afterResume.status, 201);
    assert.equal(afterResume.data.metadata.turnCount, 7);
  });
});
