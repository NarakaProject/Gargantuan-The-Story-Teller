import { canonicalSha256 } from '../utils/canonical-json.js';

/**
 * Story Session Domain Schema & Server-Owned State Validation (M5.1).
 *
 * Separates immutable baseline (`session.json`), mutable metadata (`metadata.json`),
 * mutable authoritative story state (`state.json`), and append-only JSONL turn/summary logs.
 * Generated proposals NEVER overwrite immutable canon or arbitrary state keys.
 */

export const SESSION_SCHEMA_VERSION = '1.0.0';
export const STATE_SCHEMA_VERSION = '1.0.0';
export const TURN_SCHEMA_VERSION = '1.0.0';
export const SUMMARY_SCHEMA_VERSION = '1.0.0';

export const SESSION_STATUSES = Object.freeze(new Set(['active', 'paused', 'archived']));
export const INPUT_MODES = Object.freeze(new Set(['opening', 'say', 'do', 'event', 'freeform']));
export const DEFAULT_PROMPT_BUDGET_BYTES = 48 * 1024; // 48 KiB default for narrative turns (D1)
export const MIN_PROMPT_BUDGET_BYTES = 8 * 1024;
export const MAX_PROMPT_BUDGET_BYTES = 128 * 1024;
export const DEFAULT_AUTO_SUMMARIZE_INTERVAL = 12;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TEXT_FIELD = 2000;
const MAX_LIST_ITEMS = 60;

export function cleanStoryText(value, maxLen = MAX_TEXT_FIELD) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function hasForbiddenKeysDeep(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((v) => hasForbiddenKeysDeep(v, seen));
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (hasForbiddenKeysDeep(value[k], seen)) return true;
  }
  return false;
}

function dedupePush(list, value, maxItems = MAX_LIST_ITEMS) {
  const clean = cleanStoryText(value, 400);
  if (!clean) return;
  const key = clean.toLowerCase();
  if (list.some((item) => String(item).toLowerCase() === key)) return;
  if (list.length < maxItems) list.push(clean);
}

function removeMatching(list, value) {
  const target = cleanStoryText(value, 400).toLowerCase();
  if (!target) return list;
  return list.filter((item) => String(item).toLowerCase() !== target);
}

export function clampPromptBudget(raw) {
  if (!Number.isInteger(raw)) return DEFAULT_PROMPT_BUDGET_BYTES;
  return Math.min(MAX_PROMPT_BUDGET_BYTES, Math.max(MIN_PROMPT_BUDGET_BYTES, raw));
}

/**
 * Build immutable frozen session baseline (session.json).
 */
export function buildFrozenBaseline({
  sessionId,
  pack,
  canonContext,
  selectedCharacter,
  approvedIntegration,
  frozenExcerpts,
  draftId = null,
  language = 'en',
  openingAnchor = null,
  promptBudgetBytes = DEFAULT_PROMPT_BUDGET_BYTES,
  providerHint = null
}) {
  const nowIso = new Date().toISOString();
  const payload = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    sessionId,
    source: {
      packId: pack.id,
      packSchemaVersion: pack.schemaVersion,
      packVersion: pack.metadata.version,
      packTitle: pack.metadata.title,
      draftId: draftId || null,
      approvedIntegrationId: approvedIntegration ? approvedIntegration.id : null,
      approvedIntegrationRevision: approvedIntegration ? approvedIntegration.revision : null,
      characterId: selectedCharacter.id
    },
    frozenWorld: {
      title: pack.metadata.title,
      description: pack.metadata.description || '',
      overview: canonContext.worldOverview?.overview || '',
      setting: canonContext.worldOverview?.setting || '',
      history: Array.isArray(canonContext.worldOverview?.history) ? [...canonContext.worldOverview.history] : [],
      timeline: Array.isArray(canonContext.worldOverview?.timeline) ? canonContext.worldOverview.timeline.map((t) => ({ ...t })) : [],
      rules: Array.isArray(canonContext.canonicalFacts?.rules) ? [...canonContext.canonicalFacts.rules] : [],
      facts: Array.isArray(canonContext.canonicalFacts?.facts) ? [...canonContext.canonicalFacts.facts] : [],
      locations: Array.isArray(canonContext.locations) ? JSON.parse(JSON.stringify(canonContext.locations)) : [],
      entities: Array.isArray(canonContext.entities) ? JSON.parse(JSON.stringify(canonContext.entities)) : [],
      characters: Array.isArray(canonContext.characters) ? JSON.parse(JSON.stringify(canonContext.characters)) : [],
      style: JSON.parse(JSON.stringify(canonContext.styleGuidance || {})),
      opening: JSON.parse(JSON.stringify(canonContext.opening || {}))
    },
    frozenCharacter: JSON.parse(JSON.stringify({
      id: selectedCharacter.id,
      origin: selectedCharacter.origin,
      epistemicStatus: selectedCharacter.epistemicStatus,
      displayName: selectedCharacter.identity.displayName,
      aliases: selectedCharacter.identity.aliases || [],
      titles: selectedCharacter.identity.titles || [],
      profile: selectedCharacter.profile,
      relationships: selectedCharacter.relationships || [],
      knowledge: selectedCharacter.knowledge || { knows: [], doesNotKnow: [] },
      temporalStates: selectedCharacter.temporalStates || []
    })),
    frozenIntegration: approvedIntegration
      ? JSON.parse(JSON.stringify({
          id: approvedIntegration.id,
          revision: approvedIntegration.revision,
          openingAnchor: approvedIntegration.openingAnchor || null,
          output: approvedIntegration.output
        }))
      : null,
    frozenExcerpts: Array.isArray(frozenExcerpts) ? JSON.parse(JSON.stringify(frozenExcerpts)) : [],
    config: {
      language: language === 'id' ? 'id' : 'en',
      openingAnchor: cleanStoryText(openingAnchor || approvedIntegration?.openingAnchor || '', 240) || null,
      promptBudgetBytes: clampPromptBudget(promptBudgetBytes),
      providerHint: providerHint
        ? {
            providerId: String(providerHint.providerId || ''),
            modelId: String(providerHint.modelId || '')
          }
        : null
    },
    createdAt: nowIso
  };

  return {
    ...payload,
    baselineHash: canonicalSha256(payload)
  };
}

/**
 * Build mutable initial session metadata (metadata.json).
 */
export function buildInitialMetadata({ sessionId, title, baseline, autoSummarize = false, autoSummarizeInterval = DEFAULT_AUTO_SUMMARIZE_INTERVAL }) {
  const nowIso = baseline.createdAt || new Date().toISOString();
  const safeTitle = cleanStoryText(title, 120) || `${baseline.frozenWorld.title} — ${baseline.frozenCharacter.displayName}`.slice(0, 120);
  const safeInterval = Number.isInteger(autoSummarizeInterval) ? Math.min(50, Math.max(4, autoSummarizeInterval)) : DEFAULT_AUTO_SUMMARIZE_INTERVAL;
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    sessionId,
    title: safeTitle,
    status: 'active',
    openingGenerated: false,
    autoSummarize: Boolean(autoSummarize),
    autoSummarizeInterval: safeInterval,
    turnCount: 0,
    lastSeq: 0,
    historyRevision: 0,
    activeLastTurnId: null,
    lastSummarizedSeq: 0,
    lastTurnAt: null,
    lastSummaryAt: null,
    createdAt: nowIso,
    updatedAt: nowIso
  };
}

/**
 * Build structured authoritative initial story state (state.json) from frozen baseline.
 */
export function buildInitialStoryState(baseline) {
  const integ = baseline.frozenIntegration?.output || null;
  const startingPos = integ?.startingPosition || baseline.frozenWorld.locations?.[0]?.name || '';
  const initialSit = integ?.initialSituation || baseline.frozenWorld.opening?.startingContext || baseline.frozenWorld.opening?.scenario || '';
  const knownChars = (baseline.frozenWorld.characters || [])
    .map((c) => cleanStoryText(c.name, 120))
    .filter(Boolean);
  if (baseline.frozenCharacter.displayName && !knownChars.some((n) => n.toLowerCase() === baseline.frozenCharacter.displayName.toLowerCase())) {
    knownChars.unshift(baseline.frozenCharacter.displayName);
  }

  const relationships = (baseline.frozenCharacter.relationships || []).map((r) => ({
    target: cleanStoryText(r.targetName || r.target || '', 120),
    summary: cleanStoryText(r.summary || '', 300)
  })).filter((r) => r.target);

  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    sessionId: baseline.sessionId,
    turnCount: 0,
    lastSeq: 0,
    historyRevision: 0,
    activeLastTurnId: null,
    currentScene: cleanStoryText(initialSit, 600),
    currentLocation: cleanStoryText(startingPos, 200),
    presentCharacters: [baseline.frozenCharacter.displayName].filter(Boolean),
    knownCharacters: knownChars,
    relationships,
    importantWorldFacts: (baseline.frozenWorld.facts || []).slice(0, 20).map((f) => cleanStoryText(f, 300)).filter(Boolean),
    storyFlags: {},
    unresolvedEvents: [],
    timelineLabel: cleanStoryText(baseline.config.openingAnchor || '', 160),
    activeObjectives: [],
    characterKnowledgeDelta: [],
    temporaryConditions: [],
    manualCorrections: [],
    updatedAt: baseline.createdAt || new Date().toISOString()
  };
}

/**
 * Validate and apply a proposed state delta strictly inside allowed fields.
 * Never allows overriding immutable identity, sessionId, turnCount, lastSeq, or prototype keys.
 *
 * @param {Record<string, any>} currentState
 * @param {Record<string, any>} delta
 * @param {{ seq: number, source?: 'turn_delta' | 'manual_correction', reason?: string }} meta
 * @returns {{ nextState: Record<string, any>, appliedDelta: Record<string, any>, warnings: string[] }}
 */
export function validateAndApplyStateDelta(currentState, delta, meta = {}) {
  const warnings = [];
  const next = JSON.parse(JSON.stringify(currentState));
  const applied = {};

  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
    return { nextState: next, appliedDelta: applied, warnings };
  }
  if (hasForbiddenKeysDeep(delta)) {
    warnings.push('Ignored state delta containing disallowed prototype keys.');
    return { nextState: next, appliedDelta: applied, warnings };
  }

  if (typeof delta.currentLocation === 'string' && delta.currentLocation.trim()) {
    const val = cleanStoryText(delta.currentLocation, 200);
    if (val !== next.currentLocation) {
      next.currentLocation = val;
      applied.currentLocation = val;
    }
  }
  if (typeof delta.currentScene === 'string' && delta.currentScene.trim()) {
    const val = cleanStoryText(delta.currentScene, 600);
    if (val !== next.currentScene) {
      next.currentScene = val;
      applied.currentScene = val;
    }
  }
  if (typeof delta.timelineLabel === 'string' && delta.timelineLabel.trim()) {
    const val = cleanStoryText(delta.timelineLabel, 160);
    if (val !== next.timelineLabel) {
      next.timelineLabel = val;
      applied.timelineLabel = val;
    }
  }

  if (Array.isArray(delta.presentCharacters)) {
    const cleaned = delta.presentCharacters
      .filter((s) => typeof s === 'string')
      .map((s) => cleanStoryText(s, 120))
      .filter(Boolean)
      .slice(0, 25);
    if (cleaned.length > 0) {
      next.presentCharacters = cleaned;
      applied.presentCharacters = cleaned;
      for (const name of cleaned) dedupePush(next.knownCharacters, name, MAX_LIST_ITEMS);
    }
  }
  if (Array.isArray(delta.addKnownCharacters)) {
    const added = [];
    for (const name of delta.addKnownCharacters) {
      if (typeof name !== 'string') continue;
      const before = next.knownCharacters.length;
      dedupePush(next.knownCharacters, name, MAX_LIST_ITEMS);
      if (next.knownCharacters.length > before) added.push(cleanStoryText(name, 120));
    }
    if (added.length > 0) applied.addKnownCharacters = added;
  }

  if (Array.isArray(delta.addObjectives)) {
    const added = [];
    for (const item of delta.addObjectives) {
      if (typeof item !== 'string') continue;
      const before = next.activeObjectives.length;
      dedupePush(next.activeObjectives, item, 30);
      if (next.activeObjectives.length > before) added.push(cleanStoryText(item, 300));
    }
    if (added.length > 0) applied.addObjectives = added;
  }
  if (Array.isArray(delta.resolveObjectives)) {
    const removed = [];
    for (const item of delta.resolveObjectives) {
      if (typeof item !== 'string') continue;
      const before = next.activeObjectives.length;
      next.activeObjectives = removeMatching(next.activeObjectives, item);
      if (next.activeObjectives.length < before) removed.push(cleanStoryText(item, 300));
    }
    if (removed.length > 0) applied.resolveObjectives = removed;
  }

  if (Array.isArray(delta.addUnresolvedEvents)) {
    const added = [];
    for (const item of delta.addUnresolvedEvents) {
      if (typeof item !== 'string') continue;
      const before = next.unresolvedEvents.length;
      dedupePush(next.unresolvedEvents, item, 40);
      if (next.unresolvedEvents.length > before) added.push(cleanStoryText(item, 300));
    }
    if (added.length > 0) applied.addUnresolvedEvents = added;
  }
  if (Array.isArray(delta.resolveEvents)) {
    const removed = [];
    for (const item of delta.resolveEvents) {
      if (typeof item !== 'string') continue;
      const before = next.unresolvedEvents.length;
      next.unresolvedEvents = removeMatching(next.unresolvedEvents, item);
      if (next.unresolvedEvents.length < before) removed.push(cleanStoryText(item, 300));
    }
    if (removed.length > 0) applied.resolveEvents = removed;
  }

  if (Array.isArray(delta.addWorldFacts)) {
    const added = [];
    for (const item of delta.addWorldFacts) {
      if (typeof item !== 'string') continue;
      const before = next.importantWorldFacts.length;
      dedupePush(next.importantWorldFacts, item, MAX_LIST_ITEMS);
      if (next.importantWorldFacts.length > before) added.push(cleanStoryText(item, 300));
    }
    if (added.length > 0) applied.addWorldFacts = added;
  }

  if (Array.isArray(delta.addConditions)) {
    const added = [];
    for (const item of delta.addConditions) {
      if (typeof item !== 'string') continue;
      const before = next.temporaryConditions.length;
      dedupePush(next.temporaryConditions, item, 25);
      if (next.temporaryConditions.length > before) added.push(cleanStoryText(item, 200));
    }
    if (added.length > 0) applied.addConditions = added;
  }
  if (Array.isArray(delta.removeConditions)) {
    const removed = [];
    for (const item of delta.removeConditions) {
      if (typeof item !== 'string') continue;
      const before = next.temporaryConditions.length;
      next.temporaryConditions = removeMatching(next.temporaryConditions, item);
      if (next.temporaryConditions.length < before) removed.push(cleanStoryText(item, 200));
    }
    if (removed.length > 0) applied.removeConditions = removed;
  }

  if (delta.setFlags && typeof delta.setFlags === 'object' && !Array.isArray(delta.setFlags)) {
    const flagEntries = Object.entries(delta.setFlags).slice(0, 20);
    const updatedFlags = {};
    for (const [k, v] of flagEntries) {
      if (FORBIDDEN_KEYS.has(k) || !/^[a-zA-Z0-9_.-]{1,64}$/.test(k)) continue;
      if (typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) {
        const cleanVal = typeof v === 'string' ? cleanStoryText(v, 200) : v;
        next.storyFlags[k] = cleanVal;
        updatedFlags[k] = cleanVal;
      }
    }
    if (Object.keys(updatedFlags).length > 0) applied.setFlags = updatedFlags;
  }

  if (Array.isArray(delta.relationshipUpdates)) {
    const updatedRels = [];
    for (const rel of delta.relationshipUpdates.slice(0, 15)) {
      if (!rel || typeof rel !== 'object') continue;
      const target = cleanStoryText(rel.target || '', 120);
      const summary = cleanStoryText(rel.summary || '', 300);
      if (!target || !summary) continue;
      const idx = next.relationships.findIndex((r) => r.target.toLowerCase() === target.toLowerCase());
      if (idx >= 0) next.relationships[idx] = { target, summary };
      else if (next.relationships.length < 40) next.relationships.push({ target, summary });
      updatedRels.push({ target, summary });
    }
    if (updatedRels.length > 0) applied.relationshipUpdates = updatedRels;
  }

  if (Array.isArray(delta.characterKnowledgeChanges)) {
    const addedKnowledge = [];
    for (const item of delta.characterKnowledgeChanges.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const characterName = cleanStoryText(item.characterName || item.characterId || '', 120);
      const statement = cleanStoryText(item.statement || '', 400);
      if (!characterName || !statement) continue;
      const dup = next.characterKnowledgeDelta.some(
        (k) => k.characterName.toLowerCase() === characterName.toLowerCase() && k.statement.toLowerCase() === statement.toLowerCase()
      );
      if (dup) continue;
      const entry = {
        characterName,
        statement,
        learnedAtSeq: Number.isInteger(meta.seq) ? meta.seq : next.lastSeq,
        source: meta.source === 'manual_correction' ? 'manual_correction' : 'session_event'
      };
      if (next.characterKnowledgeDelta.length < 80) {
        next.characterKnowledgeDelta.push(entry);
        addedKnowledge.push(entry);
      }
    }
    if (addedKnowledge.length > 0) applied.characterKnowledgeChanges = addedKnowledge;
  }

  // Explicit manual state correction audit record
  if (meta.source === 'manual_correction' && Object.keys(applied).length > 0) {
    if (!Array.isArray(next.manualCorrections)) next.manualCorrections = [];
    next.manualCorrections.push({
      ts: typeof meta.ts === 'string' ? meta.ts : new Date().toISOString(),
      reason: cleanStoryText(meta.reason || 'Manual state edit by player.', 240),
      fields: Object.keys(applied)
    });
    if (next.manualCorrections.length > 50) {
      next.manualCorrections = next.manualCorrections.slice(-50);
    }
  }

  next.updatedAt = typeof meta.ts === 'string' ? meta.ts : new Date().toISOString();
  return { nextState: next, appliedDelta: applied, warnings };
}

/**
 * Deterministically reconstruct authoritative story state S(k) by replaying the
 * immutable frozen baseline plus ordered active turns and logged state_correction records.
 *
 * Guarantees S'(n) = apply(S(n-1), delta(T'(n))) on regeneration and deterministic crash recovery.
 *
 * @param {Record<string, any>} baseline
 * @param {Record<string, any>[]} replayableRecords - active turn and state_correction records
 * @param {{ lastSeq?: number, historyRevision?: number, activeLastTurnId?: string | null, updatedAt?: string }} [options]
 * @returns {Record<string, any>}
 */
export function reconstructStateFromHistory(baseline, replayableRecords = [], options = {}) {
  let state = buildInitialStoryState(baseline);
  const ordered = [...replayableRecords]
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => (Number.isInteger(a.seq) ? a.seq : 0) - (Number.isInteger(b.seq) ? b.seq : 0));

  let activeTurnCount = 0;
  let correctionCount = 0;
  let lastAppliedSeq = 0;
  let lastTurnId = null;
  let lastTs = baseline.createdAt || new Date().toISOString();

  for (const rec of ordered) {
    const isCorrection = rec.recordType === 'state_correction';
    const isTurn = rec.recordType === 'turn' || !rec.recordType;
    if (!isCorrection && !isTurn) continue;

    if (rec.appliedStateDelta && typeof rec.appliedStateDelta === 'object' && Object.keys(rec.appliedStateDelta).length > 0) {
      const applied = validateAndApplyStateDelta(state, rec.appliedStateDelta, {
        seq: Number.isInteger(rec.seq) ? rec.seq : lastAppliedSeq,
        source: isCorrection ? 'manual_correction' : 'turn_delta',
        reason: isCorrection ? rec.reason : undefined,
        ts: rec.ts
      });
      state = applied.nextState;
    }

    if (Number.isInteger(rec.seq) && rec.seq > lastAppliedSeq) {
      lastAppliedSeq = rec.seq;
    }
    if (typeof rec.ts === 'string') {
      lastTs = rec.ts;
    }
    if (isCorrection) {
      correctionCount += 1;
    } else {
      activeTurnCount += 1;
      if (typeof rec.turnId === 'string') lastTurnId = rec.turnId;
    }
  }

  state.turnCount = activeTurnCount;
  state.lastSeq = Number.isInteger(options.lastSeq) ? options.lastSeq : lastAppliedSeq;
  state.historyRevision = Number.isInteger(options.historyRevision)
    ? options.historyRevision
    : activeTurnCount + correctionCount;
  state.activeLastTurnId = options.activeLastTurnId !== undefined ? options.activeLastTurnId : lastTurnId;
  state.updatedAt = typeof options.updatedAt === 'string' ? options.updatedAt : lastTs;
  return state;
}
