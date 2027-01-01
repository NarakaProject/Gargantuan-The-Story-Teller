import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INTEGRATION_STATES,
  applyLifecycleTransition,
  assertTransition,
  canTransition
} from '../../characters/approval-machine.js';
import { discoverCharacterCandidates } from '../../characters/discovery.js';
import {
  UnconfiguredGenerationPort,
  buildGenerationRequest,
  validateGenerationResult
} from '../../characters/generation-port.js';
import {
  resolveIdentityGroups,
  validateResolutionInput
} from '../../characters/identity-resolver.js';
import {
  CHARACTER_ORIGINS,
  CHARACTER_SCHEMA_VERSION,
  EPISTEMIC_STATUSES,
  buildUserCharacterRecord,
  projectLegacyCharacter,
  validateProvenance
} from '../../characters/schema.js';
import {
  normalizeLegacyTimelineReferences,
  validateIntegrationProposal
} from '../../characters/validator.js';
import { parseDocumentRaw } from '../../narratives/document-parser.js';
import { getNarrativeContext } from '../../narratives/context-provider.js';
import { MockGenerationAdapter } from '../helpers/mock-generation-adapter.js';

async function getCtx(pack) {
  return getNarrativeContext({ store: { getPack: async () => ({ found: true, valid: true, pack }) } }, { packId: pack.id });
}

function makeSyntheticPack(extra = {}) {
  return {
    schemaVersion: '1.1.0',
    id: 'alpine-signal',
    metadata: {
      title: 'Alpine Signal Station',
      description: 'Remote weather and relay station high above the pass.',
      version: '1.0.0',
      author: 'Test',
      language: 'en',
      tags: ['mystery']
    },
    world: {
      overview: 'A timber-and-stone relay outpost staffed through winter.',
      setting: 'High alpine pass',
      history: 'Built to relay storm warnings.',
      timeline: [{ period: 'Autumn Storm', event: 'Upper mast cable snapped during gale.' }],
      rules: ['All radio logs must be countersigned.'],
      facts: ['The east trail closes after first snow.']
    },
    locations: [{ id: 'watch-room', name: 'Watch Room', description: 'Top-floor radio deck.' }],
    entities: [],
    characters: [
      {
        id: 'tomas-reed',
        name: 'Tomas Reed',
        role: 'Senior Radio Operator',
        personality: 'Steady, methodical',
        background: 'Staffed the pass for seven winters.',
        relationships: [{ target: 'Nora Halvorsen', summary: 'Shift partner' }],
        knowledge: {
          knows: ['How to recalibrate the shortwave relay'],
          doesNotKnow: ['Who cut the auxiliary line']
        }
      },
      {
        id: 'nora-halvorsen',
        name: 'Nora Halvorsen',
        role: 'Meteorologist',
        personality: 'Observant, brisk',
        background: 'Transferred from the valley archive.',
        relationships: [{ target: 'Tomas Reed', summary: 'Station supervisor' }],
        knowledge: {
          knows: ['Barometer patterns before whiteouts'],
          doesNotKnow: ['The sealed cellar combination']
        }
      }
    ],
    style: { tone: 'quiet', genre: 'mystery', themes: ['isolation'], guidance: 'Grounded sensory detail.' },
    opening: { scenario: 'Evening shift begins.', startingContext: 'Fog settles around the ridge.' },
    customSections: [],
    extensions: {},
    documents: [],
    source: { format: 'json', importedAt: '2026-01-01T00:00:00.000Z', warnings: [], ignoredContent: [] },
    ...extra
  };
}

function makeDocFromText(id, title, text, format = 'markdown', order = 0) {
  const buf = Buffer.from(text, 'utf8');
  const parsed = parseDocumentRaw(buf, { sourceFormat: format, filename: `${id}.md` });
  return {
    id,
    title,
    titleSource: 'user',
    role: 'character_reference',
    order,
    sourceFormat: format,
    filename: `${id}.md`,
    rawStorage: {
      revision: 1,
      filename: `${id}.r1.raw`,
      byteLength: parsed.byteLength,
      sha256: parsed.sha256,
      encoding: 'utf-8',
      hasBom: parsed.hasBom,
      hasTrailingNewline: parsed.hasTrailingNewline
    },
    blocks: parsed.blocks,
    sections: parsed.sections,
    headingCandidates: parsed.headingCandidates,
    relationships: [],
    ambiguities: parsed.ambiguities,
    warnings: parsed.warnings,
    committedAt: '2026-01-01T00:00:00.000Z'
  };
}

describe('M3.1 — character schema, provenance & legacy adapter', () => {
  it('keeps epistemicStatus and origin strictly separate', () => {
    assert.deepEqual([...EPISTEMIC_STATUSES].sort(), ['explicit', 'inferred', 'unresolved']);
    assert.deepEqual(
      [...CHARACTER_ORIGINS].sort(),
      ['document_discovered', 'generated', 'legacy_pack', 'user_confirmed', 'user_created', 'user_manual']
    );
    assert.equal(CHARACTER_SCHEMA_VERSION, '1.0.0');
  });

  it('validates provenance strictly without allowing fabricated document metadata on legacy records', () => {
    assert.equal(
      validateProvenance(
        { packId: 'alpine-signal', packSchemaVersion: '1.1.0', sourcePath: 'characters[0].background' },
        'legacy_pack'
      ).valid,
      true
    );
    assert.equal(
      validateProvenance(
        {
          packId: 'alpine-signal',
          packSchemaVersion: '1.1.0',
          sourcePath: 'characters[0].background',
          documentId: 'fake-doc',
          sha256: 'a'.repeat(64)
        },
        'legacy_pack'
      ).valid,
      false
    );
    assert.equal(
      validateProvenance(
        {
          documentId: 'doc-1',
          documentTitle: 'Crew Notes',
          sectionPath: ['Characters'],
          blockIds: ['b0'],
          lineStart: 1,
          lineEnd: 3,
          sha256: 'b'.repeat(64),
          sourceFormat: 'markdown'
        },
        'document_discovered'
      ).valid,
      true
    );
    assert.equal(
      validateProvenance({ documentId: 'doc-1', sha256: 'not-hex' }, 'document_discovered').valid,
      false
    );
    assert.equal(
      validateProvenance({ requestId: 'req_1', integrationId: 'intg_1' }, 'generated').valid,
      true
    );
    assert.equal(validateProvenance({ requestId: 'req_1' }, 'generated').valid, false);
    assert.equal(
      validateProvenance({ packId: 'alpine-signal', confirmedAt: '2026-01-01T00:00:00Z' }, 'user_confirmed').valid,
      true
    );
    assert.equal(validateProvenance({ packId: 'alpine-signal' }, 'user_created').valid, true);
    assert.equal(validateProvenance({ packId: 'alpine-signal' }, 'user_manual').valid, true);
  });

  it('projects legacy characters read-only with exact sourcePath provenance', () => {
    const pack = makeSyntheticPack();
    const before = JSON.stringify(pack);
    const projected = projectLegacyCharacter(pack.characters[0], 0, pack);
    assert.equal(JSON.stringify(pack), before);
    assert.equal(projected.origin, 'legacy_pack');
    assert.equal(projected.epistemicStatus, 'explicit');
    assert.equal(projected.provenance.sourcePath, 'characters[0]');
    assert.equal(projected.provenance.documentId, undefined);
    assert.equal(projected.facts.find((f) => f.field === 'background').provenance.sourcePath, 'characters[0].background');
    assert.equal(projected.knowledge.knows[0].provenance.sourcePath, 'characters[0].knowledge.knows[0]');
    assert.equal(projected.knowledge.doesNotKnow[0].provenance.sourcePath, 'characters[0].knowledge.doesNotKnow[0]');
  });

  it('ignores client-spoofed origin/epistemicStatus/provenance and rejects prototype pollution', () => {
    const built = buildUserCharacterRecord(
      {
        displayName: 'Maren Solberg',
        role: 'Supply Courier',
        aliases: ['Courier Maren', 'M. Solberg'],
        origin: 'legacy_pack',
        epistemicStatus: 'unresolved',
        provenance: { documentId: 'spoofed' }
      },
      'alpine-signal'
    );
    assert.equal(built.valid, true);
    assert.equal(built.character.origin, 'user_created');
    assert.equal(built.character.epistemicStatus, 'explicit');
    assert.equal(built.character.provenance.kind, 'user_created');
    assert.equal(built.character.provenance.documentId, undefined);

    const polluted = JSON.parse('{"displayName":"Bad","__proto__":{"polluted":true}}');
    const rejected = buildUserCharacterRecord(polluted, 'alpine-signal');
    assert.equal(rejected.valid, false);
    assert.equal(rejected.errors[0].code, 'FORBIDDEN_KEY');

    assert.equal(buildUserCharacterRecord({ displayName: '' }, 'alpine-signal').valid, false);
    assert.equal(buildUserCharacterRecord({ displayName: 'Ok', id: '../escape' }, 'alpine-signal').valid, false);
  });
});

describe('M3.1 — conservative deterministic character discovery', () => {
  it('discovers legacy, explicit section headings, key lines, and user chars without capitalized-noun false positives', () => {
    const docText = [
      '# Field Notes',
      '',
      'The North Ridge Observatory overlooks the Winter Pass every Tuesday.',
      '',
      '## Characters',
      '',
      '### Lukas Berg',
      'Role: Lineman',
      'Repairs tower insulators along the east ridge.',
      '',
      '## Maintenance Log',
      '',
      'Character: Astrid Lind',
      'Role: Archivist',
      'Checked the Weather Station inventory in October.'
    ].join('\n');

    const pack = makeSyntheticPack({ documents: [makeDocFromText('field-notes', 'Field Notes', docText)] });
    const userBuilt = buildUserCharacterRecord({ displayName: 'Henrik Dahl', role: 'Surveyor' }, pack.id);
    const candidates = discoverCharacterCandidates(pack, [userBuilt.character]);

    const names = candidates.map((c) => c.character.identity.displayName);
    assert.deepEqual(names, ['Tomas Reed', 'Nora Halvorsen', 'Lukas Berg', 'Astrid Lind', 'Henrik Dahl']);

    // False positives ignored
    assert.equal(names.includes('North Ridge Observatory'), false);
    assert.equal(names.includes('Winter Pass'), false);
    assert.equal(names.includes('Weather Station'), false);

    // Document candidates remain unconfirmed with exact provenance
    const lukas = candidates.find((c) => c.character.identity.displayName === 'Lukas Berg');
    assert.equal(lukas.candidateType, 'document_character_candidate');
    assert.equal(lukas.confirmed, false);
    assert.equal(lukas.character.origin, 'document_discovered');
    assert.equal(lukas.character.epistemicStatus, 'unresolved');
    assert.equal(lukas.character.profile.role, 'Lineman');
    assert.equal(lukas.character.provenance.documentId, 'field-notes');
    assert.equal(lukas.character.provenance.sha256.length, 64);

    // Legacy relationship target resolved deterministically
    const tomas = candidates.find((c) => c.character.id === 'tomas-reed');
    assert.equal(tomas.character.relationships[0].targetCharacterId, 'nora-halvorsen');
  });
});

describe('M3.2 — identity resolution (no auto-merge)', () => {
  it('flags exact name, alias, honorific, similar name, and conflicting descriptions without auto-merging', () => {
    const docText = [
      '## Characters',
      '',
      '### Tomas Reed',
      'Role: Night Watchman',
      'Arrived last spring from the harbor.',
      '',
      '### Captain Nora Halvorsen',
      'Role: Meteorologist',
      '',
      '### Tomas Read',
      'Role: Courier'
    ].join('\n');

    const pack = makeSyntheticPack({ documents: [makeDocFromText('dossier', 'Dossier', docText)] });
    const aliasUser = buildUserCharacterRecord(
      { displayName: 'N. Halvorsen', aliases: ['Nora Halvorsen'], role: 'Cartographer' },
      pack.id
    ).character;
    const candidates = discoverCharacterCandidates(pack, [aliasUser]);
    const res = resolveIdentityGroups(candidates, []);

    assert.equal(res.hasUnresolved, true);
    assert.ok(res.matches.every((m) => m.autoMerged === false));

    const matchTypes = new Set(res.matches.map((m) => m.matchType));
    assert.ok(matchTypes.has('exact_normalized_name'));
    assert.ok(matchTypes.has('alias_match'));
    assert.ok(matchTypes.has('title_stripped_match'));
    assert.ok(matchTypes.has('similar_name'));

    // Conflicting role & background surfaced on exact match
    assert.ok(res.conflicts.some((c) => c.field === 'profile.role'));
    assert.ok(res.conflicts.some((c) => c.field === 'profile.background'));

    // keep_separate resolution marks pair resolved and suppresses conflict
    const exactMatch = res.matches.find((m) => m.matchType === 'exact_normalized_name');
    const keepRes = validateResolutionInput(
      { action: 'keep_separate', candidateIds: exactMatch.candidateIds, confirmed: true },
      new Set(candidates.map((c) => c.candidateId))
    );
    assert.equal(keepRes.valid, true);
    const afterKeep = resolveIdentityGroups(candidates, [keepRes.record]);
    const updatedMatch = afterKeep.matches.find((m) => m.pairId === exactMatch.pairId);
    assert.equal(updatedMatch.status, 'resolved_keep_separate');
  });

  it('requires confirmed: true and distinct valid candidateIds', () => {
    const validIds = new Set(['a', 'b']);
    assert.equal(validateResolutionInput({ action: 'merge', candidateIds: ['a', 'b'] }, validIds).valid, false);
    assert.equal(validateResolutionInput({ action: 'delete', candidateIds: ['a', 'b'], confirmed: true }, validIds).valid, false);
    assert.equal(validateResolutionInput({ action: 'merge', candidateIds: ['a'], confirmed: true }, validIds).valid, false);
    assert.equal(validateResolutionInput({ action: 'merge', candidateIds: ['a', 'a'], confirmed: true }, validIds).valid, false);
    assert.equal(validateResolutionInput({ action: 'merge', candidateIds: ['a', 'missing'], confirmed: true }, validIds).valid, false);
  });
});

describe('M3.2 — structured canon & timeline validator (no keyword hacks)', () => {
  it('detects structured errors and warnings while avoiding speculative prose keyword rejections', async () => {
    const pack = makeSyntheticPack();
    const ctx = await getCtx(pack);
    const tl = normalizeLegacyTimelineReferences(ctx);
    assert.equal(tl[0].isChronologicallyOrdered, false);
    assert.equal(tl[0].verified, false);

    const char = projectLegacyCharacter(pack.characters[0], 0, pack);
    char.relationships.push({ id: 'r_missing', targetCharacterId: 'ghost-id', targetName: 'Ghost', summary: 'Unknown' });
    char.temporalStates = [
      { anchorLabel: 'Autumn Storm', stateSummary: 'At the upper relay.' },
      { anchorLabel: 'Autumn Storm', stateSummary: 'Recovering in the valley.' }
    ];

    // Prose containing words like "magic" or "dragon" MUST NOT trigger false-positive canon error
    const cleanCheck = validateIntegrationProposal({
      character: projectLegacyCharacter(pack.characters[0], 0, pack),
      integrationOutput: {
        characterId: 'tomas-reed',
        startingPosition: 'Near the shortwave desk reading a book about magic and dragons.',
        narrativeRelationship: 'Station veteran starting the evening watch.',
        initialSituation: 'Static hums across the receiver.',
        immediateContext: 'Frost gathers along the glass.',
        relevantKnowledge: { knows: [], doesNotKnow: [] },
        claims: [],
        proposedNewEntities: []
      },
      canonContext: ctx,
      allCharacters: [char],
      origin: 'user_manual'
    });
    assert.equal(cleanCheck.canApprove, true);
    assert.equal(cleanCheck.status, 'valid');

    // Structured failures
    const badCheck = validateIntegrationProposal({
      character: char,
      integrationOutput: {
        characterId: 'wrong-id',
        startingPosition: '',
        narrativeRelationship: 'Shift lead',
        initialSituation: 'Storm hits',
        immediateContext: 'Power flickers',
        relevantKnowledge: {
          knows: ['Who cut the auxiliary line'],
          doesNotKnow: ['How to recalibrate the shortwave relay']
        },
        claims: [
          { text: 'Saw the flare.', citedProvenanceIds: ['fake-ref'] },
          { text: 'Heard footsteps.', citedProvenanceIds: [] }
        ],
        proposedNewEntities: [{ name: 'Spare Lantern', type: 'item' }]
      },
      canonContext: ctx,
      allCharacters: [char, char],
      openingAnchor: 'Autumn Storm',
      origin: 'generated'
    });

    const codes = new Set(badCheck.findings.map((f) => f.code));
    assert.equal(badCheck.canApprove, false);
    assert.ok(codes.has('DUPLICATE_ACTIVE_IDENTITY'));
    assert.ok(codes.has('IDENTITY_MISMATCH'));
    assert.ok(codes.has('MISSING_REQUIRED_FIELD'));
    assert.ok(codes.has('KNOWLEDGE_CONFLICT'));
    assert.ok(codes.has('MISSING_RELATIONSHIP_TARGET'));
    assert.ok(codes.has('TEMPORAL_ANCHOR_MISMATCH'));
    assert.ok(codes.has('UNVERIFIED_LEGACY_TIMELINE'));
    assert.ok(codes.has('UNSUPPORTED_PROVENANCE_REF'));
    assert.ok(codes.has('UNSUPPORTED_CLAIM'));
    assert.ok(codes.has('NEW_SUPPORTING_ENTITIES'));
  });
});

describe('M3.2 — provider-neutral generation port & approval state machine', () => {
  it('builds isolated generation request and rejects unconfigured live generation with 501', async () => {
    const pack = makeSyntheticPack();
    const ctx = await getCtx(pack);
    const char = projectLegacyCharacter(pack.characters[0], 0, pack);
    const req = buildGenerationRequest({ language: 'id', character: char, canonContext: ctx, openingAnchor: 'Autumn Storm' });
    assert.equal(req.trustBoundary.narrativeDataIsUntrusted, true);
    assert.equal(req.trustBoundary.allowCanonOverride, false);
    assert.equal(req.language, 'id');

    const port = new UnconfiguredGenerationPort();
    assert.equal(port.isConfigured(), false);
    await assert.rejects(() => port.generate(req), (err) => {
      assert.equal(err.statusCode, 501);
      assert.equal(err.code, 'PROVIDER_NOT_CONFIGURED');
      return true;
    });

    const mock = new MockGenerationAdapter();
    const res = await mock.generate(req);
    assert.equal(validateGenerationResult(res, req.requestId).valid, true);
    assert.equal(validateGenerationResult(res, 'wrong-req-id').valid, false);
    assert.equal(validateGenerationResult({ status: 'ok', requestId: req.requestId, output: {} }, req.requestId).valid, false);
    assert.equal(validateGenerationResult({ status: 'error', error: { code: 'RATE_LIMITED', retryable: true } }).valid, false);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => mock.generate({ ...req, signal: ac.signal }), (err) => err.code === 'CANCELLED');
  });

  it('enforces explicit immutable approval state machine transitions', () => {
    assert.equal(INTEGRATION_STATES.length, 6);
    assert.equal(canTransition('candidate', 'pending_review'), true);
    assert.equal(canTransition('pending_review', 'approved'), true);
    assert.equal(canTransition('pending_review', 'needs_revision'), true);
    assert.equal(canTransition('pending_review', 'rejected'), true);
    assert.equal(canTransition('needs_revision', 'superseded'), true);
    assert.equal(canTransition('approved', 'superseded'), true);

    assert.equal(canTransition('approved', 'rejected'), false);
    assert.equal(canTransition('rejected', 'approved'), false);
    assert.equal(canTransition('superseded', 'pending_review'), false);
    assert.throws(() => assertTransition('approved', 'rejected'), (err) => err.statusCode === 409 && err.code === 'INVALID_STATE_TRANSITION');

    const initial = { id: 'intg_1', state: 'pending_review', output: { startingPosition: 'Dock' }, lifecycleHistory: [] };
    const approved = applyLifecycleTransition(initial, 'approved', { actor: 'user', reason: 'Looks accurate.' });
    assert.equal(initial.state, 'pending_review');
    assert.equal(approved.state, 'approved');
    assert.equal(approved.lifecycleHistory.length, 1);
    assert.deepEqual(approved.output, { startingPosition: 'Dock' });
  });
});
