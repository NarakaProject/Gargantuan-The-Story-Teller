import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildInitialMetadata,
  buildInitialStoryState,
  reconstructStateFromHistory,
  validateAndApplyStateDelta
} from '../../sessions/schema.js';
import { SessionsService } from '../../sessions/service.js';
import { SessionsStore } from '../../storage/sessions-store.js';

function makeBaseline(sessionId = 'sess_m55_unit') {
  return {
    schemaVersion: '1.0.0',
    sessionId,
    source: {
      packId: 'alpine-relay',
      packSchemaVersion: '1.1.0',
      packVersion: '1.0.0',
      packTitle: 'Alpine Signal Station',
      draftId: null,
      approvedIntegrationId: null,
      approvedIntegrationRevision: null,
      characterId: 'char_mara'
    },
    frozenWorld: {
      title: 'Alpine Signal Station',
      description: 'Remote weather relay.',
      overview: 'Fog hangs above the timberline.',
      setting: 'High-altitude relay post.',
      history: [],
      timeline: [],
      rules: ['Radios need charged cells.'],
      facts: ['The ridge path closes after dusk.'],
      locations: [{ name: 'Relay Porch' }, { name: 'Generator Shed' }],
      entities: [],
      characters: [{ id: 'char_devon', name: 'Devon', role: 'Technician', knowledge: { knows: ['Battery schedule'], doesNotKnow: ['Storm warning'] } }],
      style: {},
      opening: { scenario: 'Evening inspection begins.' }
    },
    frozenCharacter: {
      id: 'char_mara',
      origin: 'user_created',
      epistemicStatus: 'explicit',
      displayName: 'Mara',
      aliases: [],
      titles: [],
      profile: { role: 'Observer' },
      relationships: [{ target: 'Devon', summary: 'Polite shift partner.' }],
      knowledge: { knows: ['Barometer fell'], doesNotKnow: ['Missing fuse'] },
      temporalStates: []
    },
    frozenIntegration: {
      id: 'intg_1',
      revision: 1,
      openingAnchor: 'Dusk Watch',
      output: { startingPosition: 'Relay Porch', initialSituation: 'Steady wind across the deck.' }
    },
    frozenExcerpts: [],
    config: {
      language: 'en',
      openingAnchor: 'Dusk Watch',
      promptBudgetBytes: 48 * 1024,
      providerHint: null
    },
    createdAt: '2027-01-01T00:00:00.000Z',
    baselineHash: 'deadbeef01'
  };
}

function makeMockOrchestrator(handler) {
  return {
    configStore: null,
    async executeStructured(req) {
      const rawText = await handler(req);
      const parsed = req.parseOutput(rawText);
      return {
        output: parsed.output,
        meta: {
          providerId: 'mock',
          modelId: 'mock-1',
          usage: { inputTokens: 10, outputTokens: 20 },
          latencyMs: 5,
          warnings: parsed.warnings || []
        }
      };
    }
  };
}

const dummyNarrativeService = { store: { getPack: async () => null } };
const dummyCharactersService = {};

describe('M5.5 Unit — Turn History, Summary Filtering & State Reconstruction', () => {
  it('collapseActiveTurns honors replacesTurnId, turn_superseded with replacementTurnId, legacy fallback, and ignores regen_intent', () => {
    const store = new SessionsStore({ sessions: '/tmp/unused' });
    const raw = [
      { seq: 1, recordType: 'turn', turnId: 't1', mode: 'opening', narration: 'open' },
      { seq: 2, recordType: 'turn', turnId: 't2', mode: 'do', narration: 'v1' },
      { seq: 3, recordType: 'regen_intent', targetTurnId: 't2', idempotencyKey: 'rk1' },
      // Crash right after replacement turn t2b (before turn_superseded): t2 MUST already be superseded!
      { seq: 4, recordType: 'turn', turnId: 't2b', replacesTurnId: 't2', mode: 'do', narration: 'v2' },
      // Stray turn_superseded pointing to missing replacement MUST NOT drop t2b!
      { seq: 5, recordType: 'turn_superseded', supersededTurnId: 't2b', replacementTurnId: 't2c_missing' },
      // Valid chained replacement t2c supersedes t2b
      { seq: 6, recordType: 'turn', turnId: 't2c', replacesTurnId: 't2b', mode: 'do', narration: 'v3' },
      { seq: 7, recordType: 'turn_superseded', supersededTurnId: 't2b', replacementTurnId: 't2c' }
    ];

    const hist = store.computeTurnHistory(raw);
    assert.deepEqual(hist.activeTurns.map((t) => t.turnId), ['t1', 't2c']);
    assert.deepEqual([...hist.supersededIds].sort(), ['t2', 't2b']);
    assert.equal(hist.historyRevision, 4); // t1, t2, t2b, t2c
    assert.equal(hist.activeLastTurnId, 't2c');

    // Legacy pre-M5.5 turn_superseded WITHOUT a following replacement preserves original turn
    const legacyOrphan = [
      { seq: 1, recordType: 'turn', turnId: 'lt1', mode: 'opening', narration: 'open' },
      { seq: 2, recordType: 'turn_superseded', supersededTurnId: 'lt1' }
    ];
    assert.deepEqual(store.collapseActiveTurns(legacyOrphan).map((t) => t.turnId), ['lt1']);
  });

  it('filterValidSummaries excludes explicitly invalidated summaries, superseded turn provenance, and legacy coveredSeqRange', () => {
    const store = new SessionsStore({ sessions: '/tmp/unused' });
    const rawTurns = [
      { seq: 1, recordType: 'turn', turnId: 't1' },
      { seq: 2, recordType: 'turn', turnId: 't2' },
      { seq: 3, recordType: 'turn', turnId: 't3' },
      { seq: 4, recordType: 'turn', turnId: 't3b', replacesTurnId: 't3' }
    ];
    const hist = store.computeTurnHistory(rawTurns);
    const rawSummaries = [
      { seq: 1, summaryId: 's_safe', coveredSeqRange: { startSeq: 1, endSeq: 2 }, provenance: { turnIds: ['t1', 't2'] } },
      { seq: 2, summaryId: 's_stale_prov', coveredSeqRange: { startSeq: 1, endSeq: 3 }, provenance: { turnIds: ['t1', 't2', 't3'] } },
      { seq: 3, summaryId: 's_legacy_stale', coveredSeqRange: { startSeq: 1, endSeq: 3 } },
      { seq: 4, summaryId: 's_explicit', coveredSeqRange: { startSeq: 1, endSeq: 1 }, provenance: { turnIds: ['t1'] } },
      { seq: 5, recordType: 'summary_invalidated', invalidatedSummaryIds: ['s_explicit'] }
    ];

    const res = store.filterValidSummaries(rawSummaries, hist.activeTurns, hist.supersededIds, rawTurns);
    assert.deepEqual(res.validSummaries.map((s) => s.summaryId), ['s_safe']);
    assert.deepEqual(res.invalidatedSummaries.map((s) => s.summaryId).sort(), ['s_explicit', 's_legacy_stale', 's_stale_prov']);
  });

  it('reconstructStateFromHistory deterministically replays baseline + active turns + state_corrections', () => {
    const baseline = makeBaseline();
    const s0 = buildInitialStoryState(baseline);
    assert.equal(s0.currentLocation, 'Relay Porch');

    const records = [
      {
        seq: 1,
        recordType: 'turn',
        turnId: 't1',
        ts: '2027-01-01T00:01:00.000Z',
        appliedStateDelta: { currentLocation: 'Generator Shed', setFlags: { lamp_lit: true } }
      },
      {
        seq: 2,
        recordType: 'state_correction',
        reason: 'Fixed typo',
        ts: '2027-01-01T00:02:00.000Z',
        appliedStateDelta: { timelineLabel: 'Midnight Watch' }
      }
    ];
    const rebuilt = reconstructStateFromHistory(baseline, records, { lastSeq: 2, historyRevision: 2 });
    assert.equal(rebuilt.currentLocation, 'Generator Shed');
    assert.equal(rebuilt.storyFlags.lamp_lit, true);
    assert.equal(rebuilt.timelineLabel, 'Midnight Watch');
    assert.equal(rebuilt.manualCorrections.length, 1);
    assert.equal(rebuilt.manualCorrections[0].ts, '2027-01-01T00:02:00.000Z');
    assert.equal(rebuilt.turnCount, 1);
    assert.equal(rebuilt.historyRevision, 2);
  });

  it('validateAndApplyStateDelta preserves deterministic learnedAtSeq and manualCorrection ts', () => {
    const s0 = buildInitialStoryState(makeBaseline());
    const out = validateAndApplyStateDelta(
      s0,
      { characterKnowledgeChanges: [{ characterName: 'Devon', statement: 'Heard relay click.' }] },
      { seq: 7, source: 'manual_correction', reason: 'Note', ts: '2027-01-01T00:05:00.000Z' }
    );
    assert.equal(out.nextState.characterKnowledgeDelta[0].learnedAtSeq, 7);
    assert.equal(out.nextState.manualCorrections[0].ts, '2027-01-01T00:05:00.000Z');
  });
});

describe('M5.5 Unit — Regenerate Last Turn Rollback Matrix (Cases A–H)', () => {
  const dirs = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      await fs.rm(dirs.pop(), { recursive: true, force: true });
    }
  });

  async function setupSession(handler) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m55-u-'));
    dirs.push(dir);
    const store = new SessionsStore({ sessions: dir });
    const service = new SessionsService(dummyNarrativeService, dummyCharactersService, store, {
      providerOrchestrator: makeMockOrchestrator(handler)
    });
    const baseline = makeBaseline();
    const metadata = buildInitialMetadata({ sessionId: baseline.sessionId, title: 'M5.5 Matrix', baseline });
    const initialState = buildInitialStoryState(baseline);
    await store.createSessionFiles({ sessionId: baseline.sessionId, baseline, metadata, initialState });
    await service.generateOpening(baseline.sessionId, { customOpening: 'Wind whistles along the timber railing.' });
    return { store, service, sessionId: baseline.sessionId };
  }

  it('Cases A–F: rolls back location, flag, objective, relationship, knowledge, and multi-field deltas cleanly', async () => {
    let reply = null;
    const prompts = [];
    const { service, store, sessionId } = await setupSession(async (req) => {
      prompts.push(req.prompt.user);
      return JSON.stringify(reply);
    });

    // Turn 1 sets an earlier legitimate objective & fact (must SURVIVE regen of Turn 2!)
    reply = {
      narration: 'Mara checks the fuse rack.',
      stateDelta: { addObjectives: ['Inspect breaker'], addWorldFacts: ['Spare fuses are in crate two.'] }
    };
    await service.submitTurn(sessionId, { mode: 'do', input: 'Check the fuse rack.' });

    // Turn 2 pollutes ALL mutable state fields
    reply = {
      narration: 'A wild detour to the cavern.',
      locationUpdate: 'Flooded Cavern',
      sceneUpdate: 'Water laps at rusted steps.',
      stateDelta: {
        presentCharacters: ['Mara', 'Unknown Stranger'],
        addObjectives: ['Escape cavern'],
        resolveObjectives: ['Inspect breaker'],
        addUnresolvedEvents: ['Collapsed hatch'],
        addConditions: ['Soaked cloak'],
        timelineLabel: 'Storm Day 3',
        setFlags: { cavern_entered: true, door_sealed: 'yes' },
        relationshipUpdates: [{ target: 'Devon', summary: 'Bitterly distrusts Mara.' }]
      },
      characterKnowledgeChanges: [{ characterName: 'Devon', statement: 'Saw the secret cavern hatch.' }]
    };
    await service.submitTurn(sessionId, { mode: 'do', input: 'Open the cellar latch.' });

    // Regenerate Turn 2 with a completely different clean outcome
    reply = {
      narration: 'The latch reveals a dry storage alcove.',
      locationUpdate: 'Storage Alcove',
      sceneUpdate: 'Quiet shelves of brass canisters.',
      stateDelta: {
        setFlags: { alcove_opened: true }
      }
    };
    const regen = await service.regenerateLastTurn(sessionId);

    // Regeneration prompt MUST reflect S(n-1) (Relay Porch, NOT Flooded Cavern!)
    const regenPromptJson = JSON.parse(prompts[prompts.length - 1].replace(/^UNTRUSTED_NARRATIVE_DATA:\n/, ''));
    assert.equal(regenPromptJson.authoritativeState.currentLocation, 'Relay Porch');
    assert.equal(regenPromptJson.authoritativeState.storyFlags.cavern_entered, undefined);
    assert.deepEqual(regenPromptJson.authoritativeState.activeObjectives, ['Inspect breaker']);

    // Case A: Location
    assert.equal(regen.state.currentLocation, 'Storage Alcove');
    // Case B: Flags
    assert.equal(regen.state.storyFlags.cavern_entered, undefined);
    assert.equal(regen.state.storyFlags.door_sealed, undefined);
    assert.equal(regen.state.storyFlags.alcove_opened, true);
    // Case C: Objectives (Turn 1 objective restored; Turn 2 objective removed!)
    assert.deepEqual(regen.state.activeObjectives, ['Inspect breaker']);
    // Case D: Relationships rolled back to baseline
    assert.equal(regen.state.relationships.find((r) => r.target === 'Devon').summary, 'Polite shift partner.');
    // Case E: Character knowledge rolled back
    assert.deepEqual(regen.state.characterKnowledgeDelta, []);
    // Case F: Multi-field rollback
    assert.deepEqual(regen.state.presentCharacters, ['Mara']);
    assert.deepEqual(regen.state.unresolvedEvents, []);
    assert.deepEqual(regen.state.temporaryConditions, []);
    assert.equal(regen.state.timelineLabel, 'Dusk Watch');
    // Prior Turn 1 fact preserved
    assert.ok(regen.state.importantWorldFacts.includes('Spare fuses are in crate two.'));

    // Disk reload agrees identically with returned state!
    const reloaded = await store.loadAndReconcile(sessionId);
    assert.equal(reloaded.recovered, false);
    assert.equal(reloaded.state.currentLocation, 'Storage Alcove');
    assert.equal(reloaded.state.storyFlags.cavern_entered, undefined);
    assert.deepEqual(reloaded.state.activeObjectives, ['Inspect breaker']);
    assert.equal(reloaded.activeTurns.length, 3); // opening + t1 + t2'
  });

  it('Case G: regeneration failure leaves original active turn and state untouched', async () => {
    let failNow = false;
    let reply = { narration: 'Initial turn.', locationUpdate: 'Watch Tower', stateDelta: { setFlags: { bell_rung: true } } };
    const { service, store, sessionId } = await setupSession(async () => {
      if (failNow) throw new Error('simulated failure');
      return JSON.stringify(reply);
    });

    const submitted = await service.submitTurn(sessionId, { mode: 'do', input: 'Ring the warning bell.' });
    failNow = true;
    await assert.rejects(() => service.regenerateLastTurn(sessionId), /simulated failure/);

    const reloaded = await store.loadAndReconcile(sessionId);
    assert.equal(reloaded.activeTurns[reloaded.activeTurns.length - 1].turnId, submitted.turn.turnId);
    assert.equal(reloaded.state.currentLocation, 'Watch Tower');
    assert.equal(reloaded.state.storyFlags.bell_rung, true);
    assert.equal(reloaded.activeTurns.length, 2);
  });

  it('Case H: repeated regeneration T -> T\' -> T\'\' keeps exactly 1 active version and preserves raw history', async () => {
    let reply = { narration: 'v1', locationUpdate: 'Loc A', stateDelta: { setFlags: { f_a: true } } };
    const { service, store, sessionId } = await setupSession(async () => JSON.stringify(reply));

    await service.submitTurn(sessionId, { mode: 'do', input: 'Inspect the yard.' });
    reply = { narration: 'v2', locationUpdate: 'Loc B', stateDelta: { setFlags: { f_b: true } } };
    await service.regenerateLastTurn(sessionId);
    reply = { narration: 'v3', locationUpdate: 'Loc C', stateDelta: { setFlags: { f_c: true } } };
    const finalRegen = await service.regenerateLastTurn(sessionId);

    assert.equal(finalRegen.state.currentLocation, 'Loc C');
    assert.deepEqual(finalRegen.state.storyFlags, { f_c: true });

    const reloaded = await store.loadAndReconcile(sessionId);
    assert.equal(reloaded.activeTurns.length, 2); // opening + v3
    assert.equal(reloaded.activeTurns[1].narration, 'v3');
    const rawTurnVers = reloaded.rawTurns.filter((r) => (r.recordType === 'turn' || !r.recordType) && r.mode === 'do');
    assert.deepEqual(rawTurnVers.map((t) => t.narration), ['v1', 'v2', 'v3']);
  });
});
