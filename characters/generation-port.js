import crypto from 'node:crypto';
import { normalizeLegacyTimelineReferences } from './validator.js';

/**
 * Provider-Neutral Integration Generation Port (Abstract Contract Only).
 *
 * M3 NEVER imports Groq, Gemini, OpenRouter, API keys, retries, rotation, or HTTP clients.
 * M4 will supply a real implementation of this port later.
 */

export const EXPECTED_OUTPUT_SCHEMA = 'character_integration_result_v1';

/**
 * Build a provider-independent generation request envelope with strict trust boundaries.
 * Never includes secrets, credentials, or internal filesystem paths.
 */
export function buildGenerationRequest({
  requestId,
  task = 'character_integration_draft',
  language = 'en',
  character,
  canonContext,
  openingAnchor = null,
  revisionFeedback = '',
  previousDraftRef = null,
  signal = null
}) {
  if (task !== 'character_integration_draft' && task !== 'character_integration_revision') {
    throw new TypeError(`Unsupported generation task "${task}".`);
  }
  if (!character || !character.id) {
    throw new TypeError('character with stable id is required.');
  }
  if (!canonContext || !canonContext.pack) {
    throw new TypeError('canonContext from getNarrativeContext() is required.');
  }

  return {
    requestId: requestId || `req_${crypto.randomUUID()}`,
    task,
    language: language === 'id' ? 'id' : 'en',
    trustBoundary: {
      narrativeDataIsUntrusted: true,
      allowCanonOverride: false,
      allowSystemInstructionOverride: false
    },
    character: {
      id: character.id,
      displayName: character.identity.displayName,
      origin: character.origin,
      epistemicStatus: character.epistemicStatus,
      profile: character.profile,
      relationships: character.relationships,
      knowledge: character.knowledge,
      temporalStates: character.temporalStates
    },
    canonContext: {
      packId: canonContext.pack.id,
      packVersion: canonContext.pack.version,
      worldOverview: canonContext.worldOverview,
      canonicalFacts: canonContext.canonicalFacts,
      locations: canonContext.locations,
      entities: canonContext.entities,
      characters: canonContext.characters,
      styleGuidance: canonContext.styleGuidance,
      opening: canonContext.opening,
      documents: (canonContext.documents || []).map((d) => ({
        id: d.id,
        title: d.title,
        role: d.role,
        roleAuthority: 'descriptive_only',
        sha256: d.sha256,
        sections: d.sections
      }))
    },
    timelineConstraints: {
      anchorLabel: openingAnchor || null,
      legacyReferences: normalizeLegacyTimelineReferences(canonContext),
      explicitCharacterStates: character.temporalStates || []
    },
    provenanceReferences: (canonContext.provenance || []).map((p) => p.section),
    revisionFeedback: typeof revisionFeedback === 'string' ? revisionFeedback.trim() : '',
    previousDraftRef,
    expectedOutputSchema: EXPECTED_OUTPUT_SCHEMA,
    signal
  };
}

/**
 * Validate a normalized result returned by any IntegrationGenerationPort implementation.
 */
export function validateGenerationResult(result, expectedRequestId) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { valid: false, error: { code: 'MALFORMED_OUTPUT', message: 'Generation result must be a plain object.' } };
  }
  if (result.status === 'error') {
    const err = result.error || {};
    return {
      valid: false,
      error: {
        code: typeof err.code === 'string' ? err.code : 'GENERATION_FAILED',
        retryable: Boolean(err.retryable),
        safeMessage: typeof err.safeMessage === 'string' ? err.safeMessage : 'Generation failed.'
      }
    };
  }
  if (result.status !== 'ok') {
    return { valid: false, error: { code: 'MALFORMED_OUTPUT', message: 'Result status must be "ok" or "error".' } };
  }
  if (expectedRequestId && result.requestId !== expectedRequestId) {
    return { valid: false, error: { code: 'MALFORMED_OUTPUT', message: 'Result requestId does not match request.' } };
  }
  const out = result.output;
  if (!out || typeof out !== 'object' || Array.isArray(out)) {
    return { valid: false, error: { code: 'MALFORMED_OUTPUT', message: 'Result output must be an object.' } };
  }
  for (const field of ['startingPosition', 'narrativeRelationship', 'initialSituation', 'immediateContext']) {
    if (typeof out[field] !== 'string' || !out[field].trim()) {
      return { valid: false, error: { code: 'MALFORMED_OUTPUT', message: `Missing required output field "${field}".` } };
    }
  }
  return { valid: true, output: out, meta: result.meta || {} };
}

/**
 * Default unconfigured port used until M4 AI Provider Engine is implemented.
 * Always reports PROVIDER_NOT_CONFIGURED (HTTP 501) honestly — never fakes AI output.
 */
export class UnconfiguredGenerationPort {
  isConfigured() {
    return false;
  }

  async generate() {
    const err = new Error('No AI provider adapter is configured yet. Provider integration is planned for M4.');
    err.statusCode = 501;
    err.code = 'PROVIDER_NOT_CONFIGURED';
    throw err;
  }
}
