import crypto from 'node:crypto';
import { getNarrativeContext } from '../narratives/context-provider.js';
import { PROMPT_VERSION } from '../providers/prompt-builder.js';
import { isPostRenameError } from '../storage/atomic.js';
import { canonicalSha256 } from '../utils/canonical-json.js';
import { applyLifecycleTransition } from './approval-machine.js';
import { discoverCharacterCandidates } from './discovery.js';
import {
  UnconfiguredGenerationPort,
  buildGenerationRequest,
  validateGenerationResult
} from './generation-port.js';
import { resolveIdentityGroups, validateResolutionInput } from './identity-resolver.js';
import {
  INTEGRATION_SCHEMA_VERSION,
  MAX_INTEGRATION_REVISIONS,
  SESSION_DRAFT_SCHEMA_VERSION,
  buildUserCharacterRecord,
  cleanCharText
} from './schema.js';
import {
  normalizeLegacyTimelineReferences,
  validateIntegrationProposal
} from './validator.js';

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Deterministic canonical canon snapshot hash (v1.0.0).
 * Replaces raw JSON.stringify hashing with key-sorted canonical JSON over an explicit manifest.
 */
export function computeCanonSnapshotHash(packId, pack, selectedCharacter, canonContext, approvedParentId = null) {
  return canonicalSha256({
    snapshotSchemaVersion: '1.0.0',
    contextSelectionVersion: '1.0.0',
    promptVersion: PROMPT_VERSION,
    packId,
    packSchemaVersion: pack.schemaVersion,
    packVersion: pack.metadata.version,
    characterHash: canonicalSha256(selectedCharacter),
    worldOverview: canonContext.worldOverview,
    canonicalFacts: canonContext.canonicalFacts,
    locations: canonContext.locations,
    entities: canonContext.entities,
    characters: canonContext.characters,
    styleGuidance: canonContext.styleGuidance,
    opening: canonContext.opening,
    documentManifest: (canonContext.documents || []).map((d) => ({
      id: d.id,
      role: d.role,
      sha256: d.sha256,
      sectionIds: (d.sections || []).map((s) => s.id)
    })),
    approvedBaselineIntegrationId: approvedParentId ?? null
  });
}

function normalizeManualOutput(rawOutput, characterId) {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) {
    throw makeError(400, 'INVALID_INPUT', 'Manual integration output must be a plain object.');
  }
  const cleanList = (arr) =>
    Array.isArray(arr) ? arr.filter((s) => typeof s === 'string').map(cleanCharText).filter(Boolean) : [];
  return {
    characterId,
    startingPosition: cleanCharText(rawOutput.startingPosition || ''),
    narrativeRelationship: cleanCharText(rawOutput.narrativeRelationship || ''),
    initialSituation: cleanCharText(rawOutput.initialSituation || ''),
    immediateContext: cleanCharText(rawOutput.immediateContext || ''),
    relevantKnowledge: {
      knows: cleanList(rawOutput.relevantKnowledge?.knows),
      doesNotKnow: cleanList(rawOutput.relevantKnowledge?.doesNotKnow)
    },
    proposedNewEntities: Array.isArray(rawOutput.proposedNewEntities)
      ? rawOutput.proposedNewEntities
          .filter((e) => e && typeof e === 'object')
          .map((e) => ({
            name: cleanCharText(e.name || ''),
            type: cleanCharText(e.type || ''),
            reason: cleanCharText(e.reason || ''),
            isCanon: false // Server-enforced: never auto-canon!
          }))
      : [],
    claims: Array.isArray(rawOutput.claims)
      ? rawOutput.claims
          .filter((c) => c && typeof c === 'object')
          .map((c) => ({
            text: cleanCharText(c.text || ''),
            citedProvenanceIds: cleanList(c.citedProvenanceIds),
            epistemicStatus: 'inferred' // Server-enforced: never auto-canon!
          }))
      : []
  };
}

export class CharactersService {
  /**
   * @param {import('../narratives/service.js').NarrativeService} narrativeService
   * @param {import('../storage/characters-store.js').CharactersStore} charactersStore
   * @param {{ generationPort?: any }} [options]
   */
  constructor(narrativeService, charactersStore, options = {}) {
    this.narrativeService = narrativeService;
    this.charactersStore = charactersStore;
    this.generationPort = options.generationPort || new UnconfiguredGenerationPort();
  }

  async requireHealthyPack(packId) {
    const res = await this.narrativeService.store.getPack(packId);
    if (!res.found) {
      throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
    }
    if (!res.valid || !res.pack) {
      throw makeError(422, 'CORRUPT_PACK', res.error || `Narrative pack "${packId}" is unreadable.`);
    }
    return res.pack;
  }

  async persistIntegrationsSafe(packId, intgFile, expectedRecordId = null, expectedState = null) {
    try {
      await this.charactersStore.writeIntegrationsFile(packId, intgFile);
    } catch (error) {
      // F4: Distinguish pre-rename failure vs post-rename durability uncertainty
      if (isPostRenameError(error)) {
        try {
          const check = await this.charactersStore.readIntegrationsFile(packId);
          const hit = expectedRecordId ? check.integrations.find((i) => i.id === expectedRecordId) : null;
          if (!expectedRecordId || (hit && (!expectedState || hit.state === expectedState))) {
            throw makeError(
              500,
              'COMMITTED_DURABILITY_UNCERTAIN',
              'Integration update committed to disk, but directory sync failed. Verify state before retrying.',
              { commitOutcome: 'COMMITTED_DURABILITY_UNCERTAIN' }
            );
          }
        } catch (verifyErr) {
          if (verifyErr.code === 'COMMITTED_DURABILITY_UNCERTAIN') throw verifyErr;
        }
        throw makeError(
          500,
          'RECOVERY_REQUIRED',
          'Integration write entered an uncertain post-rename state.',
          { commitOutcome: 'RECOVERY_REQUIRED' }
        );
      }
      throw error;
    }
  }

  async discover(packId) {
    const pack = await this.requireHealthyPack(packId);
    const charFile = await this.charactersStore.readCharactersFile(packId);
    const candidates = discoverCharacterCandidates(pack, charFile.characters);
    const resolution = resolveIdentityGroups(candidates, charFile.resolutions);
    const canonContext = await getNarrativeContext(this.narrativeService, { packId });
    return {
      packId,
      packVersion: pack.metadata.version,
      candidates,
      identityResolution: resolution,
      resolutionHistory: charFile.resolutions,
      timelineReferences: normalizeLegacyTimelineReferences(canonContext),
      providerConfigured: this.generationPort.isConfigured()
    };
  }

  async list(packId) {
    await this.requireHealthyPack(packId);
    const charFile = await this.charactersStore.readCharactersFile(packId);
    return {
      packId,
      characters: charFile.characters,
      resolutions: charFile.resolutions
    };
  }

  async createCharacter(packId, input) {
    return this.charactersStore.withPackLock(packId, async () => {
      const pack = await this.requireHealthyPack(packId);
      const built = buildUserCharacterRecord(input, packId);
      if (!built.valid || !built.character) {
        throw makeError(400, 'INVALID_CHARACTER', 'Character validation failed.', { errors: built.errors });
      }

      const charFile = await this.charactersStore.readCharactersFile(packId);
      const legacyIds = new Set((pack.characters || []).map((c) => c.id));
      if (legacyIds.has(built.character.id) || charFile.characters.some((c) => c.id === built.character.id)) {
        throw makeError(409, 'DUPLICATE_CHARACTER_ID', `Character ID "${built.character.id}" already exists in pack "${packId}".`);
      }

      charFile.characters.push(built.character);
      await this.charactersStore.writeCharactersFile(packId, charFile);
      return { character: built.character };
    });
  }

  async resolveIdentity(packId, input) {
    return this.charactersStore.withPackLock(packId, async () => {
      const pack = await this.requireHealthyPack(packId);
      const charFile = await this.charactersStore.readCharactersFile(packId);
      const candidates = discoverCharacterCandidates(pack, charFile.characters);
      const validIds = new Set(candidates.map((c) => c.candidateId));
      const check = validateResolutionInput(input, validIds);
      if (!check.valid) {
        throw makeError(400, 'INVALID_RESOLUTION', check.error);
      }
      charFile.resolutions.push(check.record);
      await this.charactersStore.writeCharactersFile(packId, charFile);
      const updated = resolveIdentityGroups(candidates, charFile.resolutions);
      return {
        resolution: check.record,
        identityResolution: updated,
        resolutionHistory: charFile.resolutions
      };
    });
  }

  async getCharacterOrThrow(packId, characterId) {
    const pack = await this.requireHealthyPack(packId);
    const charFile = await this.charactersStore.readCharactersFile(packId);
    const candidates = discoverCharacterCandidates(pack, charFile.characters);
    const hit = candidates.find((c) => c.character.id === characterId);
    if (!hit) {
      throw makeError(404, 'CHARACTER_NOT_FOUND', `Character "${characterId}" was not found in pack "${packId}".`);
    }
    return { pack, charFile, candidates, selected: hit };
  }

  async listIntegrations(packId) {
    await this.requireHealthyPack(packId);
    const intgFile = await this.charactersStore.readIntegrationsFile(packId);
    const draftsFile = await this.charactersStore.readDraftsFile(packId);
    return {
      packId,
      integrations: intgFile.integrations,
      drafts: draftsFile.drafts,
      providerConfigured: this.generationPort.isConfigured()
    };
  }

  async prepareIntegration(packId, input) {
    if (!input || !input.characterId) {
      throw makeError(400, 'MISSING_CHARACTER_ID', 'characterId is required.');
    }
    const { pack, candidates, selected } = await this.getCharacterOrThrow(packId, input.characterId);
    const canonContext = await getNarrativeContext(this.narrativeService, { packId });
    const language = input.language === 'id' ? 'id' : 'en';
    const openingAnchor = typeof input.openingAnchor === 'string' && input.openingAnchor.trim()
      ? input.openingAnchor.trim()
      : null;

    const generationRequest = buildGenerationRequest({
      task: 'character_integration_draft',
      language,
      character: selected.character,
      canonContext,
      openingAnchor,
      revisionFeedback: input.revisionFeedback || ''
    });

    return {
      packId,
      packVersion: pack.metadata.version,
      character: selected.character,
      candidateType: selected.candidateType,
      confirmedIdentity: selected.confirmed,
      canonSnapshotHash: computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null),
      providerConfigured: this.generationPort.isConfigured(),
      preparedRequest: {
        ...generationRequest,
        signal: undefined
      },
      candidateCount: candidates.length
    };
  }

  async createManualIntegration(packId, input) {
    if (!input || !input.characterId) {
      throw makeError(400, 'MISSING_CHARACTER_ID', 'characterId is required.');
    }
    return this.charactersStore.withPackLock(packId, async () => {
      const { pack, candidates, selected } = await this.getCharacterOrThrow(packId, input.characterId);
      const canonContext = await getNarrativeContext(this.narrativeService, { packId });
      const intgFile = await this.charactersStore.readIntegrationsFile(packId);

      const language = input.language === 'id' ? 'id' : 'en';
      const openingAnchor = typeof input.openingAnchor === 'string' && input.openingAnchor.trim()
        ? input.openingAnchor.trim()
        : null;
      const normalizedOutput = normalizeManualOutput(input.output, selected.character.id);
      const validation = validateIntegrationProposal({
        character: selected.character,
        integrationOutput: normalizedOutput,
        canonContext,
        allCharacters: candidates.map((c) => c.character),
        existingIntegrations: intgFile.integrations,
        openingAnchor,
        origin: 'user_manual'
      });

      const nowIso = new Date().toISOString();
      const id = `intg_${crypto.randomUUID().slice(0, 12)}`;
      const record = {
        schemaVersion: INTEGRATION_SCHEMA_VERSION,
        id,
        chainId: id, // Server-owned
        parentIntegrationId: null, // Server-owned
        revision: 1, // Server-owned
        packId,
        packVersion: pack.metadata.version,
        characterId: selected.character.id,
        characterOrigin: selected.character.origin,
        origin: 'user_manual', // Server-enforced
        epistemicStatus: 'unresolved', // Never auto-canon
        state: 'pending_review',
        language,
        openingAnchor,
        output: normalizedOutput,
        validation,
        canonSnapshotHash: computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null),
        provenance: {
          kind: 'user_manual',
          packId,
          integrationId: id,
          characterSourceProvenance: selected.character.provenance,
          createdAt: nowIso
        },
        lifecycleHistory: [
          { from: 'candidate', to: 'pending_review', actor: 'user', reason: 'Manual integration draft submitted.', acknowledgedWarnings: [], ts: nowIso }
        ],
        createdAt: nowIso,
        updatedAt: nowIso
      };

      intgFile.integrations.push(record);
      await this.persistIntegrationsSafe(packId, intgFile, id, 'pending_review');
      return { integration: record };
    });
  }

  /**
   * M4 Two-Phase Generation:
   * - Phase 1 (lock): read state, capture immutable snapshot & request, release lock.
   * - Network call (NO LOCK): call generationPort, validate output, check cancellation.
   * - Phase 2 (lock): re-verify pack/character/canon snapshot hash, assign SERVER-OWNED
   *   chainId/parentIntegrationId/revision (M-02), persist atomically.
   */
  async generateIntegration(packId, input, signal = null) {
    if (!input || !input.characterId) {
      throw makeError(400, 'MISSING_CHARACTER_ID', 'characterId is required.');
    }
    if (signal?.aborted) {
      throw makeError(499, 'REQUEST_CANCELLED', 'Generation request was cancelled.');
    }

    // Fail fast before acquiring lock if unconfigured/locked
    if (!this.generationPort.isConfigured()) {
      await this.generationPort.generate({
        task: 'character_integration_draft',
        character: { id: input.characterId },
        canonContext: { pack: { id: packId } }
      });
    }

    // PHASE 1 — Capture immutable snapshot under lock, then RELEASE lock
    const snapshot = await this.charactersStore.withPackLock(packId, async () => {
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Generation request was cancelled.');
      }
      const { pack, selected } = await this.getCharacterOrThrow(packId, input.characterId);
      const canonContext = await getNarrativeContext(this.narrativeService, { packId });
      const language = input.language === 'id' ? 'id' : 'en';
      const openingAnchor = typeof input.openingAnchor === 'string' && input.openingAnchor.trim()
        ? input.openingAnchor.trim()
        : null;
      const capturedHash = computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null);
      const req = buildGenerationRequest({
        task: 'character_integration_draft',
        language,
        character: selected.character,
        canonContext,
        openingAnchor,
        revisionFeedback: typeof input.revisionFeedback === 'string' ? input.revisionFeedback : '',
        previousDraftRef: null,
        signal
      });
      return {
        packVersion: pack.metadata.version,
        characterId: selected.character.id,
        characterOrigin: selected.character.origin,
        language,
        openingAnchor,
        capturedHash,
        req
      };
    });

    // NETWORK CALL — NO PACK LOCK HELD (M-03!)
    const rawResult = await this.generationPort.generate(snapshot.req);
    const validatedResult = validateGenerationResult(rawResult, snapshot.req.requestId);
    if (!validatedResult.valid) {
      throw makeError(422, validatedResult.error.code, validatedResult.error.message || validatedResult.error.safeMessage);
    }
    if (signal?.aborted) {
      throw makeError(499, 'REQUEST_CANCELLED', 'Generation request was cancelled before commit.');
    }

    // PHASE 2 — Reacquire lock, verify pack & canon snapshot unchanged, assign SERVER-OWNED lineage (M-02!)
    return this.charactersStore.withPackLock(packId, async () => {
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Generation request was cancelled before commit.');
      }
      const { pack, candidates, selected } = await this.getCharacterOrThrow(packId, snapshot.characterId);
      const canonContext = await getNarrativeContext(this.narrativeService, { packId });
      const currentHash = computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null);
      if (currentHash !== snapshot.capturedHash) {
        throw makeError(
          409,
          'STALE_CANON_SNAPSHOT',
          'Narrative Pack or character data changed while generation was running. Re-run generation against current canon.'
        );
      }

      const intgFile = await this.charactersStore.readIntegrationsFile(packId);
      const validation = validateIntegrationProposal({
        character: selected.character,
        integrationOutput: { ...validatedResult.output, characterId: selected.character.id },
        canonContext,
        allCharacters: candidates.map((c) => c.character),
        existingIntegrations: intgFile.integrations,
        openingAnchor: snapshot.openingAnchor,
        origin: 'generated'
      });

      const nowIso = new Date().toISOString();
      const id = `intg_${crypto.randomUUID().slice(0, 12)}`;
      const record = {
        schemaVersion: INTEGRATION_SCHEMA_VERSION,
        id,
        chainId: id, // Server-owned: ignores client chainId (M-02)
        parentIntegrationId: null, // Server-owned: ignores client parentIntegrationId (M-02)
        revision: 1, // Server-owned: ignores client revision (M-02)
        packId,
        packVersion: pack.metadata.version,
        characterId: selected.character.id,
        characterOrigin: snapshot.characterOrigin,
        origin: 'generated',
        epistemicStatus: 'unresolved', // Never auto-canon!
        state: 'pending_review',
        language: snapshot.language,
        openingAnchor: snapshot.openingAnchor,
        output: validatedResult.output,
        validation,
        canonSnapshotHash: currentHash,
        generationMeta: validatedResult.meta || {},
        provenance: {
          kind: 'generated',
          requestId: snapshot.req.requestId,
          integrationId: id,
          packId,
          createdAt: nowIso
        },
        lifecycleHistory: [
          { from: 'candidate', to: 'pending_review', actor: 'system', reason: 'Generated proposal validated and awaiting user review.', acknowledgedWarnings: [], ts: nowIso }
        ],
        createdAt: nowIso,
        updatedAt: nowIso
      };

      intgFile.integrations.push(record);
      await this.persistIntegrationsSafe(packId, intgFile, id, 'pending_review');
      return { integration: record };
    });
  }

  /**
   * M4 Revision:
   * - Enforces ONE pending_review revision per chain (when revising an approved parent).
   * - L-01: An `approved` parent stays `approved` until the replacement child is explicitly approved!
   * - M-03: Generated revisions execute provider call strictly OUTSIDE `withPackLock(packId)`.
   */
  async reviseIntegration(packId, integrationId, input, signal = null) {
    const revisionReason = cleanCharText(input?.revisionReason || input?.reason || '');
    const isManualRevision = Boolean(input && input.output && typeof input.output === 'object');

    if (!isManualRevision && !this.generationPort.isConfigured()) {
      await this.generationPort.generate({
        task: 'character_integration_revision',
        character: { id: 'pending' },
        canonContext: { pack: { id: packId } }
      });
    }

    // PHASE 1 — Validate parent, chain cap, single-pending rule & capture snapshot
    const phase1 = await this.charactersStore.withPackLock(packId, async () => {
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Revision request was cancelled.');
      }
      const intgFile = await this.charactersStore.readIntegrationsFile(packId);
      const idx = intgFile.integrations.findIndex((i) => i.id === integrationId);
      if (idx === -1) {
        throw makeError(404, 'INTEGRATION_NOT_FOUND', `Integration "${integrationId}" was not found.`);
      }
      const parent = intgFile.integrations[idx];
      if (parent.state === 'rejected' || parent.state === 'superseded') {
        throw makeError(409, 'INVALID_STATE_TRANSITION', `Cannot revise terminal integration in state "${parent.state}".`);
      }

      const chainItems = intgFile.integrations.filter((i) => i.chainId === parent.chainId);
      if (chainItems.length >= MAX_INTEGRATION_REVISIONS) {
        throw makeError(
          409,
          'REVISION_LIMIT_REACHED',
          `Maximum of ${MAX_INTEGRATION_REVISIONS} revisions per chain reached. Start a fresh candidate chain instead.`
        );
      }

      // One-pending-revision-per-chain rule when revising an approved parent
      if (parent.state === 'approved') {
        const pendingSibling = chainItems.find((i) => i.state === 'pending_review');
        if (pendingSibling) {
          throw makeError(
            409,
            'REVISION_CONFLICT',
            `Chain "${parent.chainId}" already has pending revision "${pendingSibling.id}". Review or revise that draft first.`
          );
        }
      }

      const { pack, candidates, selected } = await this.getCharacterOrThrow(packId, parent.characterId);
      const canonContext = await getNarrativeContext(this.narrativeService, { packId });
      const capturedHash = computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null);

      if (isManualRevision) {
        // Complete manual revision inside the single lock (no network I/O)
        const outputObj = normalizeManualOutput(input.output, parent.characterId);
        const validation = validateIntegrationProposal({
          character: selected.character,
          integrationOutput: { ...outputObj, characterId: parent.characterId, replacesIntegrationId: parent.id },
          canonContext,
          allCharacters: candidates.map((c) => c.character),
          existingIntegrations: intgFile.integrations,
          openingAnchor: parent.openingAnchor,
          origin: 'user_manual'
        });

        const nowIso = new Date().toISOString();
        const newId = `intg_${crypto.randomUUID().slice(0, 12)}`;
        const nextRecord = {
          schemaVersion: INTEGRATION_SCHEMA_VERSION,
          id: newId,
          chainId: parent.chainId,
          parentIntegrationId: parent.id,
          revision: Math.max(...chainItems.map((i) => i.revision)) + 1,
          packId,
          packVersion: pack.metadata.version,
          characterId: parent.characterId,
          characterOrigin: parent.characterOrigin,
          origin: 'user_manual',
          epistemicStatus: 'unresolved',
          state: 'pending_review',
          language: parent.language,
          openingAnchor: parent.openingAnchor,
          output: outputObj,
          previousValidationSnapshot: parent.validation,
          validation,
          revisionReason,
          canonSnapshotHash: capturedHash,
          provenance: { kind: 'user_manual', packId, integrationId: newId, parentIntegrationId: parent.id, createdAt: nowIso },
          lifecycleHistory: [
            { from: 'candidate', to: 'pending_review', actor: 'user', reason: revisionReason || 'New revision submitted.', acknowledgedWarnings: [], ts: nowIso }
          ],
          createdAt: nowIso,
          updatedAt: nowIso
        };

        // L-01: Keep an `approved` parent APPROVED until replacement child is explicitly approved!
        if (parent.state === 'pending_review') {
          const demoted = applyLifecycleTransition(parent, 'needs_revision', {
            actor: 'user',
            reason: revisionReason || 'Revision requested.'
          });
          intgFile.integrations[idx] = applyLifecycleTransition(demoted, 'superseded', {
            actor: 'user',
            reason: `Replaced by revision ${nextRecord.revision} (${newId}).`
          });
        } else if (parent.state === 'needs_revision') {
          intgFile.integrations[idx] = applyLifecycleTransition(parent, 'superseded', {
            actor: 'user',
            reason: `Replaced by revision ${nextRecord.revision} (${newId}).`
          });
        }

        intgFile.integrations.push(nextRecord);
        await this.persistIntegrationsSafe(packId, intgFile, newId, 'pending_review');
        return { completed: true, integration: nextRecord, previous: intgFile.integrations[idx] };
      }

      const req = buildGenerationRequest({
        task: 'character_integration_revision',
        language: parent.language,
        character: selected.character,
        canonContext,
        openingAnchor: parent.openingAnchor,
        revisionFeedback: revisionReason,
        previousDraftRef: { id: parent.id, revision: parent.revision },
        signal
      });
      return {
        completed: false,
        parentId: parent.id,
        parentState: parent.state,
        chainId: parent.chainId,
        characterId: parent.characterId,
        capturedHash,
        req
      };
    });

    if (phase1.completed) {
      return { integration: phase1.integration, previous: phase1.previous };
    }

    // NETWORK CALL — NO PACK LOCK HELD (M-03!)
    const rawRes = await this.generationPort.generate(phase1.req);
    const checked = validateGenerationResult(rawRes, phase1.req.requestId);
    if (!checked.valid) {
      throw makeError(422, checked.error.code, checked.error.message || checked.error.safeMessage);
    }
    if (signal?.aborted) {
      throw makeError(499, 'REQUEST_CANCELLED', 'Revision request was cancelled before commit.');
    }

    // PHASE 2 — Reacquire lock, re-validate lineage, chain cap, pending sibling & snapshot
    return this.charactersStore.withPackLock(packId, async () => {
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Revision request was cancelled before commit.');
      }
      const intgFile = await this.charactersStore.readIntegrationsFile(packId);
      const idx = intgFile.integrations.findIndex((i) => i.id === phase1.parentId);
      if (idx === -1) {
        throw makeError(409, 'REVISION_CONFLICT', 'Parent integration no longer exists.');
      }
      const parent = intgFile.integrations[idx];
      if (parent.state !== phase1.parentState) {
        throw makeError(409, 'REVISION_CONFLICT', `Parent integration state changed from "${phase1.parentState}" to "${parent.state}" during generation.`);
      }
      const chainItems = intgFile.integrations.filter((i) => i.chainId === parent.chainId);
      if (chainItems.length >= MAX_INTEGRATION_REVISIONS) {
        throw makeError(409, 'REVISION_LIMIT_REACHED', `Maximum of ${MAX_INTEGRATION_REVISIONS} revisions per chain reached.`);
      }
      if (parent.state === 'approved' && chainItems.some((i) => i.state === 'pending_review')) {
        throw makeError(409, 'REVISION_CONFLICT', 'Another pending revision was created for this chain during generation.');
      }

      const { pack, candidates, selected } = await this.getCharacterOrThrow(packId, phase1.characterId);
      const canonContext = await getNarrativeContext(this.narrativeService, { packId });
      const currentHash = computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null);
      if (currentHash !== phase1.capturedHash) {
        throw makeError(409, 'STALE_CANON_SNAPSHOT', 'Canon changed during revision generation. Please retry.');
      }

      const validation = validateIntegrationProposal({
        character: selected.character,
        integrationOutput: { ...checked.output, characterId: parent.characterId, replacesIntegrationId: parent.id },
        canonContext,
        allCharacters: candidates.map((c) => c.character),
        existingIntegrations: intgFile.integrations,
        openingAnchor: parent.openingAnchor,
        origin: 'generated'
      });

      const nowIso = new Date().toISOString();
      const newId = `intg_${crypto.randomUUID().slice(0, 12)}`;
      const nextRecord = {
        schemaVersion: INTEGRATION_SCHEMA_VERSION,
        id: newId,
        chainId: parent.chainId,
        parentIntegrationId: parent.id,
        revision: Math.max(...chainItems.map((i) => i.revision)) + 1,
        packId,
        packVersion: pack.metadata.version,
        characterId: parent.characterId,
        characterOrigin: parent.characterOrigin,
        origin: 'generated',
        epistemicStatus: 'unresolved',
        state: 'pending_review',
        language: parent.language,
        openingAnchor: parent.openingAnchor,
        output: checked.output,
        previousValidationSnapshot: parent.validation,
        validation,
        revisionReason,
        canonSnapshotHash: currentHash,
        generationMeta: checked.meta || {},
        provenance: { kind: 'generated', requestId: phase1.req.requestId, integrationId: newId, packId, parentIntegrationId: parent.id, createdAt: nowIso },
        lifecycleHistory: [
          { from: 'candidate', to: 'pending_review', actor: 'user', reason: revisionReason || 'Generated revision awaiting review.', acknowledgedWarnings: [], ts: nowIso }
        ],
        createdAt: nowIso,
        updatedAt: nowIso
      };

      // L-01: Approved parent remains APPROVED until replacement child is explicitly approved!
      if (parent.state === 'pending_review') {
        const demoted = applyLifecycleTransition(parent, 'needs_revision', {
          actor: 'user',
          reason: revisionReason || 'Revision requested.'
        });
        intgFile.integrations[idx] = applyLifecycleTransition(demoted, 'superseded', {
          actor: 'user',
          reason: `Replaced by revision ${nextRecord.revision} (${newId}).`
        });
      } else if (parent.state === 'needs_revision') {
        intgFile.integrations[idx] = applyLifecycleTransition(parent, 'superseded', {
          actor: 'user',
          reason: `Replaced by revision ${nextRecord.revision} (${newId}).`
        });
      }

      intgFile.integrations.push(nextRecord);
      await this.persistIntegrationsSafe(packId, intgFile, newId, 'pending_review');
      return { integration: nextRecord, previous: intgFile.integrations[idx] };
    });
  }

  /**
   * L-01 Atomic single-file approval:
   * Approving a replacement child supersedes any previously approved revision in the
   * SAME chain inside one atomic `writeJsonAtomic()` call to `.integrations.json`.
   */
  async decideIntegration(packId, integrationId, input) {
    if (!input || typeof input !== 'object') {
      throw makeError(400, 'INVALID_INPUT', 'Decision payload must be a JSON object.');
    }
    const decision = input.decision;
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'needs_revision') {
      throw makeError(400, 'INVALID_DECISION', 'Decision must be "approved", "rejected", or "needs_revision".');
    }

    return this.charactersStore.withPackLock(packId, async () => {
      const intgFile = await this.charactersStore.readIntegrationsFile(packId);
      const idx = intgFile.integrations.findIndex((i) => i.id === integrationId);
      if (idx === -1) {
        throw makeError(404, 'INTEGRATION_NOT_FOUND', `Integration "${integrationId}" was not found.`);
      }
      const record = intgFile.integrations[idx];

      if (decision === 'approved') {
        if (!record.validation?.canApprove) {
          throw makeError(422, 'VALIDATION_BLOCKS_APPROVAL', 'Integration has blocking validation errors and cannot be approved.');
        }
        const warningCodes = (record.validation.findings || [])
          .filter((f) => f.severity === 'warning')
          .map((f) => f.code);
        const acked = Array.isArray(input.acknowledgedWarnings) ? input.acknowledgedWarnings.map(String) : [];
        if (warningCodes.length > 0 && !warningCodes.every((c) => acked.includes(c))) {
          throw makeError(
            400,
            'WARNING_ACK_REQUIRED',
            'All validation warnings must be explicitly acknowledged before approval.',
            { requiredWarnings: warningCodes }
          );
        }

        // Verify canon snapshot has not drifted before granting approval
        const { pack, selected } = await this.getCharacterOrThrow(packId, record.characterId);
        const canonContext = await getNarrativeContext(this.narrativeService, { packId });
        const currentHash = computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null);
        if (!record.canonSnapshotHash || record.canonSnapshotHash !== currentHash) {
          throw makeError(
            409,
            'STALE_CANON_SNAPSHOT',
            'Cannot approve integration created against an outdated canon snapshot. Create a fresh revision against current canon.'
          );
        }

        // L-01: Atomically supersede any previously approved revision in this chain
        for (let i = 0; i < intgFile.integrations.length; i += 1) {
          const other = intgFile.integrations[i];
          if (i !== idx && other.chainId === record.chainId && other.state === 'approved') {
            intgFile.integrations[i] = applyLifecycleTransition(other, 'superseded', {
              actor: 'user',
              reason: `Superseded by newly approved revision ${record.revision} (${record.id}).`
            });
          }
        }
      }

      const updated = applyLifecycleTransition(record, decision, {
        actor: 'user',
        reason: typeof input.reason === 'string' ? input.reason : '',
        acknowledgedWarnings: Array.isArray(input.acknowledgedWarnings) ? input.acknowledgedWarnings.map(String) : []
      });

      intgFile.integrations[idx] = updated;
      await this.persistIntegrationsSafe(packId, intgFile, integrationId, decision);
      return { integration: updated };
    });
  }

  /**
   * M-01: Reject stale or missing canonSnapshotHash when creating SessionInitDraft.
   */
  async createSessionDraft(packId, input) {
    if (!input || !input.characterId) {
      throw makeError(400, 'MISSING_CHARACTER_ID', 'characterId is required.');
    }

    return this.charactersStore.withPackLock(packId, async () => {
      const { pack, selected } = await this.getCharacterOrThrow(packId, input.characterId);
      const intgFile = await this.charactersStore.readIntegrationsFile(packId);
      const draftsFile = await this.charactersStore.readDraftsFile(packId);
      const canonContext = await getNarrativeContext(this.narrativeService, { packId });
      const currentHash = computeCanonSnapshotHash(packId, pack, selected.character, canonContext, null);

      let approvedIntegration = null;
      if (input.approvedIntegrationId) {
        approvedIntegration = intgFile.integrations.find(
          (i) => i.id === input.approvedIntegrationId && i.characterId === selected.character.id && i.state === 'approved'
        );
        if (!approvedIntegration) {
          throw makeError(409, 'INTEGRATION_NOT_APPROVED', 'Specified integration does not exist or is not approved.');
        }
        if (!approvedIntegration.canonSnapshotHash || approvedIntegration.canonSnapshotHash !== currentHash) {
          throw makeError(
            409,
            'STALE_CANON_SNAPSHOT',
            'Approved integration snapshot does not match current canon. Revalidate or approve a fresh revision first.'
          );
        }
      } else {
        const confirmedLegacy = selected.candidateType === 'legacy_character' && input.confirmLegacyBaseline === true;
        if (!confirmedLegacy) {
          throw makeError(
            409,
            'APPROVAL_REQUIRED',
            'An approved integration revision (or explicit confirmLegacyBaseline for legacy characters) is required.'
          );
        }
      }

      const nowIso = new Date().toISOString();
      const draft = {
        schemaVersion: SESSION_DRAFT_SCHEMA_VERSION,
        draftId: `draft_${crypto.randomUUID().slice(0, 12)}`,
        status: 'draft_awaiting_m5',
        packId,
        packSchemaVersion: pack.schemaVersion,
        packVersion: pack.metadata.version,
        characterId: selected.character.id,
        characterDisplayName: selected.character.identity.displayName,
        approvedIntegrationId: approvedIntegration ? approvedIntegration.id : null,
        approvedIntegrationRevision: approvedIntegration ? approvedIntegration.revision : null,
        language: input.language === 'id' ? 'id' : 'en',
        openingAnchor: approvedIntegration?.openingAnchor || (typeof input.openingAnchor === 'string' ? input.openingAnchor.trim() : null) || null,
        canonSnapshotHash: currentHash,
        readinessStatus: 'ready_for_m5',
        provenanceReferences: (canonContext.provenance || []).map((p) => p.section),
        createdAt: nowIso
      };

      draftsFile.drafts.push(draft);
      await this.charactersStore.writeDraftsFile(packId, draftsFile);
      return { draft };
    });
  }
}
