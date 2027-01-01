import { makeProviderError } from '../providers/contract.js';
import { cleanStoryText, hasForbiddenKeysDeep } from './schema.js';

/**
 * Narrative Turn Response Parser & Safe Prose-Only Fallback (M5.2 / D3).
 *
 * Contract: `narrative_turn_v1`
 * - Prefers valid structured JSON `{ narration, dialogue[], sceneUpdate, stateDelta,
 *   characterKnowledgeChanges[], significantEvents[], continuityNotes[] }`.
 * - Rejects empty/unusable responses and JSON objects containing prototype-pollution keys.
 * - If a model returns readable plain prose without a JSON envelope (common on smaller
 *   local models), preserves the prose safely with `parseMode: 'prose_fallback'`, zero
 *   unvalidated state mutations, and a structured warning.
 */

export const TURN_OUTPUT_VERSION = 'narrative_turn_v1';

const ALLOWED_INFERRED_MODES = new Set(['say', 'do', 'event', 'freeform']);

function normalizeDialogue(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((d) => d && typeof d === 'object' && typeof d.line === 'string' && d.line.trim())
    .slice(0, 20)
    .map((d) => ({
      speaker: cleanStoryText(d.speaker || 'Unknown', 120),
      line: cleanStoryText(d.line, 1200),
      tone: cleanStoryText(d.tone || '', 80)
    }));
}

function normalizeStringArray(raw, maxItems = 15, maxLen = 300) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s) => typeof s === 'string' && s.trim())
    .slice(0, maxItems)
    .map((s) => cleanStoryText(s, maxLen));
}

export function parseNarrativeTurnOutput(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider returned empty narrative output.');
  }

  const warnings = [];
  let candidate = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(candidate);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
    warnings.push('Stripped outer markdown code fence from narrative response.');
  }

  let parsed = null;
  let isJson = false;
  if (candidate.startsWith('{')) {
    try {
      parsed = JSON.parse(candidate);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  if (!isJson) {
    // D3 safe prose-only fallback: keep readable narration, apply ZERO state mutations!
    warnings.push('Response was plain prose without valid JSON; no automatic state updates were applied.');
    return {
      output: {
        schemaVersion: TURN_OUTPUT_VERSION,
        parseMode: 'prose_fallback',
        narration: cleanStoryText(rawText, 12000),
        dialogue: [],
        proposedStateDelta: {},
        significantEvents: [],
        continuityNotes: [],
        inferredMode: null
      },
      warnings
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', 'Narrative JSON output must be an object.');
  }
  if (hasForbiddenKeysDeep(parsed)) {
    throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', 'Narrative output contained disallowed prototype keys.');
  }

  const narration = cleanStoryText(parsed.narration || '', 12000);
  if (!narration) {
    throw makeProviderError(422, 'OUTPUT_SCHEMA_INVALID', 'Narrative output is missing required "narration" text.');
  }

  const rawDelta = parsed.stateDelta && typeof parsed.stateDelta === 'object' && !Array.isArray(parsed.stateDelta)
    ? parsed.stateDelta
    : {};
  const proposedStateDelta = { ...rawDelta };

  if (typeof parsed.sceneUpdate === 'string' && parsed.sceneUpdate.trim()) {
    proposedStateDelta.currentScene = parsed.sceneUpdate.trim();
  }
  if (typeof parsed.locationUpdate === 'string' && parsed.locationUpdate.trim()) {
    proposedStateDelta.currentLocation = parsed.locationUpdate.trim();
  }
  if (Array.isArray(parsed.characterKnowledgeChanges)) {
    proposedStateDelta.characterKnowledgeChanges = parsed.characterKnowledgeChanges;
  }

  const significantEvents = normalizeStringArray(parsed.significantEvents, 10, 300);
  if (significantEvents.length > 0 && !Array.isArray(proposedStateDelta.addUnresolvedEvents)) {
    // Record significant events without silently overwriting canon or existing events
    proposedStateDelta.addWorldFacts = [
      ...(Array.isArray(proposedStateDelta.addWorldFacts) ? proposedStateDelta.addWorldFacts : []),
      ...significantEvents
    ];
  }

  const continuityNotes = normalizeStringArray(parsed.continuityNotes, 10, 300);
  const inferredMode = typeof parsed.inferredMode === 'string' && ALLOWED_INFERRED_MODES.has(parsed.inferredMode.toLowerCase())
    ? parsed.inferredMode.toLowerCase()
    : null;

  return {
    output: {
      schemaVersion: TURN_OUTPUT_VERSION,
      parseMode: 'structured_json',
      narration,
      dialogue: normalizeDialogue(parsed.dialogue),
      proposedStateDelta,
      significantEvents,
      continuityNotes,
      inferredMode
    },
    warnings
  };
}
