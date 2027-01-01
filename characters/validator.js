import { normalizeIdentityKey } from './schema.js';

/**
 * Deterministic Canon & Timeline Validator (NO speculative keyword matching).
 *
 * Strictly validates structured data only:
 * - Invalid character IDs / identity mismatches
 * - Duplicate active identities
 * - Missing relationship targets
 * - Invalid fact / provenance references
 * - Explicit knows / doesNotKnow conflicts
 * - Explicit temporal anchor mismatches
 * - Malformed integration outputs
 *
 * Unverifiable prose claims remain `warning` / `needs_review`, never speculative hard rejections.
 */

export function normalizeLegacyTimelineReferences(canonContext) {
  const rawTimeline = Array.isArray(canonContext?.worldOverview?.timeline)
    ? canonContext.worldOverview.timeline
    : [];
  return rawTimeline.map((entry, idx) => ({
    id: `tl_legacy_${idx}`,
    orderIndex: idx,
    periodLabel: entry.period || '',
    event: entry.event || '',
    isChronologicallyOrdered: false,
    epistemicStatus: 'explicit',
    origin: 'legacy_pack',
    verified: false
  }));
}

function collectValidProvenanceRefs(canonContext, character) {
  const refs = new Set();
  for (const p of canonContext?.provenance || []) {
    if (p.section) refs.add(p.section);
    if (p.documentId) refs.add(`doc:${p.documentId}`);
  }
  if (character) {
    for (const f of character.facts || []) {
      refs.add(f.id);
    }
    for (const k of character.knowledge?.knows || []) refs.add(k.id);
    for (const u of character.knowledge?.doesNotKnow || []) refs.add(u.id);
  }
  return refs;
}

/**
 * Validate a character integration proposal deterministically.
 * @param {{
 *   character: Record<string, any>,
 *   integrationOutput: Record<string, any>,
 *   canonContext: Record<string, any>,
 *   allCharacters: Array<Record<string, any>>,
 *   existingIntegrations?: Array<Record<string, any>>,
 *   openingAnchor?: string | null,
 *   origin: 'user_manual' | 'generated'
 * }} params
 */
export function validateIntegrationProposal(params) {
  const {
    character,
    integrationOutput,
    canonContext,
    allCharacters = [],
    existingIntegrations = [],
    openingAnchor = null,
    origin
  } = params;

  const findings = [];
  const add = (severity, code, field, message) => {
    findings.push({ severity, code, field, message });
  };

  if (!character || !character.id) {
    add('error', 'INVALID_CHARACTER_ID', 'character.id', 'A valid character with a stable ID is required.');
    return { status: 'invalid', canApprove: false, findings };
  }

  // Duplicate active approved integration check (excluding superseded/rejected chains)
  const dupActive = existingIntegrations.find(
    (intg) => intg.characterId === character.id && intg.state === 'approved' && intg.id !== integrationOutput?.parentIntegrationId
  );
  if (dupActive && !integrationOutput?.replacesIntegrationId) {
    add('warning', 'DUPLICATE_ACTIVE_INTEGRATION', 'characterId', `Character "${character.id}" already has approved integration "${dupActive.id}".`);
  }

  // Duplicate active character identity check
  const sameIdCount = allCharacters.filter((c) => c.id === character.id).length;
  if (sameIdCount > 1) {
    add('error', 'DUPLICATE_ACTIVE_IDENTITY', 'character.id', `Duplicate character ID "${character.id}" detected.`);
  }

  if (!integrationOutput || typeof integrationOutput !== 'object' || Array.isArray(integrationOutput)) {
    add('error', 'MALFORMED_OUTPUT', 'output', 'Integration output must be a plain object.');
    return { status: 'invalid', canApprove: false, findings };
  }

  // Identity mismatch guard
  if (integrationOutput.characterId && integrationOutput.characterId !== character.id) {
    add('error', 'IDENTITY_MISMATCH', 'output.characterId', `Integration targets "${integrationOutput.characterId}", expected "${character.id}".`);
  }

  // Required fields for a valid integration proposal
  const requiredFields = ['startingPosition', 'narrativeRelationship', 'initialSituation', 'immediateContext'];
  for (const field of requiredFields) {
    if (typeof integrationOutput[field] !== 'string' || integrationOutput[field].trim().length === 0) {
      add('error', 'MISSING_REQUIRED_FIELD', `output.${field}`, `Integration field "${field}" is required.`);
    }
  }

  // Explicit knowledge conflict checks (structured knows vs doesNotKnow only!)
  const charKnows = new Set((character.knowledge?.knows || []).map((k) => normalizeIdentityKey(k.statement)));
  const charDoesNotKnow = new Set((character.knowledge?.doesNotKnow || []).map((k) => normalizeIdentityKey(k.statement)));

  const outKnows = Array.isArray(integrationOutput.relevantKnowledge?.knows)
    ? integrationOutput.relevantKnowledge.knows
    : [];
  const outDoesNotKnow = Array.isArray(integrationOutput.relevantKnowledge?.doesNotKnow)
    ? integrationOutput.relevantKnowledge.doesNotKnow
    : [];

  const outKnowsNorm = new Set();
  for (const item of outKnows) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const norm = normalizeIdentityKey(item);
    outKnowsNorm.add(norm);
    if (charDoesNotKnow.has(norm)) {
      add('error', 'KNOWLEDGE_CONFLICT', 'output.relevantKnowledge.knows', `Character explicitly does NOT know "${item.trim()}".`);
    }
  }
  for (const item of outDoesNotKnow) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const norm = normalizeIdentityKey(item);
    if (outKnowsNorm.has(norm) || charKnows.has(norm)) {
      add('error', 'KNOWLEDGE_CONFLICT', 'output.relevantKnowledge.doesNotKnow', `Statement "${item.trim()}" conflicts with explicit known facts.`);
    }
  }

  // Missing relationship target check (when structured targetCharacterId is provided)
  const knownCharIds = new Set(allCharacters.map((c) => c.id));
  for (const legacyChar of canonContext?.characters || []) {
    knownCharIds.add(legacyChar.id);
  }
  if (Array.isArray(character.relationships)) {
    for (const rel of character.relationships) {
      if (rel.targetCharacterId && !knownCharIds.has(rel.targetCharacterId)) {
        add('warning', 'MISSING_RELATIONSHIP_TARGET', `relationships.${rel.id}`, `Relationship target character "${rel.targetCharacterId}" was not found in pack.`);
      }
    }
  }

  // Timeline / temporal anchor check (strictly structured anchors — never guesses free-form dates!)
  const legacyTimeline = normalizeLegacyTimelineReferences(canonContext);
  if (openingAnchor) {
    const matchedLegacy = legacyTimeline.find(
      (t) => normalizeIdentityKey(t.periodLabel) === normalizeIdentityKey(openingAnchor)
    );
    if (matchedLegacy) {
      add('info', 'UNVERIFIED_LEGACY_TIMELINE', 'openingAnchor', `Legacy timeline anchor "${openingAnchor}" has no verified chronological ordering.`);
    }
    const matchingStates = (character.temporalStates || []).filter(
      (ts) => normalizeIdentityKey(ts.anchorLabel) === normalizeIdentityKey(openingAnchor)
    );
    if (matchingStates.length > 1) {
      const summaries = new Set(matchingStates.map((s) => normalizeIdentityKey(s.stateSummary)));
      if (summaries.size > 1) {
        add('error', 'TEMPORAL_ANCHOR_MISMATCH', 'temporalStates', `Conflicting explicit temporal states recorded for anchor "${openingAnchor}".`);
      }
    }
  }

  // Cited provenance validation (never accept fabricated citations!)
  const validRefs = collectValidProvenanceRefs(canonContext, character);
  const claims = Array.isArray(integrationOutput.claims) ? integrationOutput.claims : [];
  for (let i = 0; i < claims.length; i += 1) {
    const claim = claims[i];
    if (!claim || typeof claim !== 'object') {
      add('error', 'MALFORMED_CLAIM', `output.claims[${i}]`, 'Claim must be a plain object.');
      continue;
    }
    const cited = Array.isArray(claim.citedProvenanceIds) ? claim.citedProvenanceIds : [];
    for (const ref of cited) {
      if (!validRefs.has(ref)) {
        add('error', 'UNSUPPORTED_PROVENANCE_REF', `output.claims[${i}].citedProvenanceIds`, `Cited provenance reference "${ref}" does not exist in context.`);
      }
    }
    if (cited.length === 0) {
      add('warning', 'UNSUPPORTED_CLAIM', `output.claims[${i}]`, 'Proposed claim has no source citation and cannot become explicit canon automatically.');
    }
  }

  // Proposed new supporting entities stay explicitly non-canon
  const proposedEntities = Array.isArray(integrationOutput.proposedNewEntities)
    ? integrationOutput.proposedNewEntities
    : [];
  if (proposedEntities.length > 0) {
    add('warning', 'NEW_SUPPORTING_ENTITIES', 'output.proposedNewEntities', `${proposedEntities.length} proposed supporting entity/entities marked non-canon pending review.`);
  }

  if (origin === 'user_manual') {
    add('info', 'MANUAL_INTEGRATION_AUTHOR', 'origin', 'Authored manually by user; not AI-generated and not automatically canon.');
  } else if (origin === 'generated') {
    add('info', 'GENERATED_PROPOSAL', 'origin', 'Generated proposal remains non-canon until explicitly approved.');
  }

  const hasError = findings.some((f) => f.severity === 'error');
  const hasWarning = findings.some((f) => f.severity === 'warning');

  return {
    status: hasError ? 'invalid' : hasWarning ? 'needs_review' : 'valid',
    canApprove: !hasError,
    requiresWarningAck: hasWarning,
    findings
  };
}
