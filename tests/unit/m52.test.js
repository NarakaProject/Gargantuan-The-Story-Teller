import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildNarrativePrompt } from '../../sessions/prompt-builder.js';
import { buildInitialStoryState, validateAndApplyStateDelta } from '../../sessions/schema.js';
import { parseNarrativeTurnOutput } from '../../sessions/turn-parser.js';

describe('M5.2 — Narrative Turn Parser, Prompt Builder & State Delta Validation', () => {
  it('parses structured JSON turns, handles code fences, prose-only fallback & rejects bad/empty/poisoned output', () => {
    const fenced = parseNarrativeTurnOutput([
      '```json',
      JSON.stringify({
        narration: 'Marta sets down the brass key.',
        dialogue: [{ speaker: 'Marta', line: 'Check the north gate.', tone: 'quiet' }],
        locationUpdate: 'Quaymaster’s Office',
        characterKnowledgeChanges: [{ characterName: 'Elias', statement: 'Spare key sits on the desk.' }],
        significantEvents: ['Key revealed'],
        inferredMode: 'say'
      }),
      '```'
    ].join('\n'));
    assert.equal(fenced.output.parseMode, 'structured_json');
    assert.equal(fenced.output.dialogue.length, 1);
    assert.equal(fenced.output.proposedStateDelta.currentLocation, 'Quaymaster’s Office');
    assert.equal(fenced.warnings.length, 1);

    // D3 prose-only fallback preserves narration and applies ZERO state mutations
    const prose = parseNarrativeTurnOutput('Fog curls around the iron bollards while the ferry horn moans twice.');
    assert.equal(prose.output.parseMode, 'prose_fallback');
    assert.ok(prose.output.narration.includes('iron bollards'));
    assert.deepEqual(prose.output.proposedStateDelta, {});
    assert.ok(prose.warnings.length >= 1);

    // Empty and prototype-polluted JSON rejected
    assert.throws(() => parseNarrativeTurnOutput('   '), (e) => e.code === 'INVALID_PROVIDER_RESPONSE');
    assert.throws(() => parseNarrativeTurnOutput('{"narration":"ok","__proto__":{"pwn":true}}'), (e) => e.code === 'OUTPUT_SCHEMA_INVALID');
    assert.throws(() => parseNarrativeTurnOutput('{"stateDelta":{}}'), (e) => e.code === 'OUTPUT_SCHEMA_INVALID');
  });

  it('builds isolated budgeted prompts separating modes, knowledge boundaries & preserving latest player input', () => {
    const baseline = {
      sessionId: 'sess_1',
      frozenWorld: {
        title: 'Harbor Test',
        overview: 'Quiet port.',
        setting: 'Coastal town.',
        rules: ['No magic.'],
        facts: ['Curfew at midnight.'],
        locations: [{ id: 'pier', name: 'Lantern Pier', description: 'Old wood.' }],
        entities: [],
        characters: [{ id: 'marta', name: 'Marta', role: 'Quaymaster', knowledge: { knows: ['Cellar exists'], doesNotKnow: ['Who tore the page'] } }],
        style: { tone: 'Quiet' },
        opening: { scenario: 'Satchel arrives.' }
      },
      frozenCharacter: {
        id: 'elias',
        displayName: 'Elias',
        profile: { role: 'Visitor' },
        relationships: [],
        knowledge: { knows: [], doesNotKnow: [] },
        temporalStates: []
      },
      frozenIntegration: null,
      frozenExcerpts: [],
      config: { language: 'en', promptBudgetBytes: 8 * 1024 }
    };
    const state = buildInitialStoryState(baseline);
    const lotsOfTurns = Array.from({ length: 20 }, (_, i) => ({
      seq: i + 1,
      mode: 'do',
      playerInput: `Action ${i} `.repeat(30),
      narration: `Narration ${i} `.repeat(50),
      dialogue: []
    }));

    const promptSay = buildNarrativePrompt({
      baseline,
      state,
      recentTurns: lotsOfTurns,
      mode: 'say',
      playerInput: 'Where is the duplicate weather ledger?',
      budgetBytes: 8 * 1024
    });

    assert.ok(promptSay.system.includes('MODE: SAY'));
    assert.ok(promptSay.user.includes('UNTRUSTED_NARRATIVE_DATA'));
    assert.ok(promptSay.user.includes('Who tore the page')); // doesNotKnow preserved!
    assert.ok(promptSay.user.includes('Where is the duplicate weather ledger?')); // latest input NEVER dropped!
    assert.ok(promptSay.diagnostics.usedBytes <= 8 * 1024 + 512);
    assert.ok(promptSay.diagnostics.droppedTurns > 0);
  });

  it('validates and ignores forbidden keys in state deltas while keeping session-scoped knowledge separate', () => {
    const baseState = {
      sessionId: 'sess_1',
      turnCount: 1,
      lastSeq: 1,
      currentScene: 'Fog',
      currentLocation: 'Pier',
      presentCharacters: ['Elias'],
      knownCharacters: ['Elias'],
      relationships: [],
      importantWorldFacts: [],
      storyFlags: {},
      unresolvedEvents: [],
      timelineLabel: '',
      activeObjectives: [],
      characterKnowledgeDelta: [],
      temporaryConditions: [],
      manualCorrections: []
    };

    const res = validateAndApplyStateDelta(baseState, {
      sessionId: 'hijacked',
      lastSeq: 999,
      currentLocation: 'Archive Room',
      addObjectives: ['Check ledger'],
      characterKnowledgeChanges: [{ characterName: 'Elias', statement: 'Learned about the tin box.' }],
      setFlags: { door_unlocked: true }
    }, { seq: 2, source: 'turn_delta' });

    assert.equal(res.nextState.sessionId, 'sess_1');
    assert.equal(res.nextState.lastSeq, 1);
    assert.equal(res.nextState.currentLocation, 'Archive Room');
    assert.equal(res.nextState.storyFlags.door_unlocked, true);
    assert.equal(res.nextState.characterKnowledgeDelta[0].learnedAtSeq, 2);
  });
});
