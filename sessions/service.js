import crypto from 'node:crypto';
import { getDocumentExcerpts, getNarrativeContext } from '../narratives/context-provider.js';
import { canonicalSha256 } from '../utils/canonical-json.js';
import { buildNarrativePrompt } from './prompt-builder.js';
import { createNarrativeStreamExtractor } from './stream-extractor.js';
import { SUMMARY_PROMPT_VERSION, buildSummaryPrompt, parseSummaryOutput } from './summarizer.js';
import {
  DEFAULT_AUTO_SUMMARIZE_INTERVAL,
  DEFAULT_PROMPT_BUDGET_BYTES,
  INPUT_MODES,
  SESSION_STATUSES,
  SUMMARY_SCHEMA_VERSION,
  TURN_SCHEMA_VERSION,
  buildFrozenBaseline,
  buildInitialMetadata,
  buildInitialStoryState,
  clampPromptBudget,
  cleanStoryText,
  reconstructStateFromHistory,
  validateAndApplyStateDelta
} from './schema.js';
import { parseNarrativeTurnOutput } from './turn-parser.js';

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Story Session Engine Service (M5.1 foundation; M5.2 turn pipeline & M5.4 summarization
 * attach cleanly onto this service).
 */
export class SessionsService {
  /**
   * @param {import('../narratives/service.js').NarrativeService} narrativeService
   * @param {import('../characters/service.js').CharactersService} charactersService
   * @param {import('../storage/sessions-store.js').SessionsStore} sessionsStore
   * @param {{ providerOrchestrator?: any, logger?: any }} [options]
   */
  constructor(narrativeService, charactersService, sessionsStore, options = {}) {
    this.narrativeService = narrativeService;
    this.charactersService = charactersService;
    this.sessionsStore = sessionsStore;
    this.providerOrchestrator = options.providerOrchestrator || null;
    this.logger = options.logger || null;
  }

  async list() {
    return this.sessionsStore.listSessions();
  }

  /**
   * Create a persistent session with a self-contained frozen baseline snapshot.
   * Accepts either `{ packId, draftId }` OR `{ packId, characterId, approvedIntegrationId?, confirmLegacyBaseline? }`.
   */
  async create(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw makeError(400, 'INVALID_INPUT', 'Session payload must be a JSON object.');
    }

    let packId = typeof input.packId === 'string' ? input.packId.trim() : '';
    let characterId = typeof input.characterId === 'string' ? input.characterId.trim() : '';
    let approvedIntegrationId = typeof input.approvedIntegrationId === 'string' && input.approvedIntegrationId.trim()
      ? input.approvedIntegrationId.trim()
      : null;
    let draftId = typeof input.draftId === 'string' && input.draftId.trim() ? input.draftId.trim() : null;
    let language = input.language === 'id' ? 'id' : (input.language === 'en' ? 'en' : null);
    let openingAnchor = typeof input.openingAnchor === 'string' ? input.openingAnchor.trim() : null;
    let confirmLegacyBaseline = input.confirmLegacyBaseline === true;

    if (!packId) {
      throw makeError(400, 'MISSING_PACK_ID', 'packId is required to create a session.');
    }

    // Resolve draft if draftId provided
    if (draftId) {
      const draftsFile = await this.charactersService.charactersStore.readDraftsFile(packId);
      const draft = draftsFile.drafts.find((d) => d.draftId === draftId);
      if (!draft) {
        throw makeError(404, 'DRAFT_NOT_FOUND', `Session draft "${draftId}" was not found in pack "${packId}".`);
      }
      characterId = draft.characterId;
      approvedIntegrationId = draft.approvedIntegrationId || null;
      language = language || draft.language || 'en';
      openingAnchor = openingAnchor || draft.openingAnchor || null;
      if (!approvedIntegrationId) confirmLegacyBaseline = true;
    }

    if (!characterId) {
      throw makeError(400, 'MISSING_CHARACTER_ID', 'characterId (or valid draftId) is required.');
    }

    const { pack, selected } = await this.charactersService.getCharacterOrThrow(packId, characterId);
    const canonContext = await getNarrativeContext(this.narrativeService, { packId });
    const intgFile = await this.charactersService.charactersStore.readIntegrationsFile(packId);

    let approvedIntegration = null;
    if (approvedIntegrationId) {
      approvedIntegration = intgFile.integrations.find(
        (i) => i.id === approvedIntegrationId && i.characterId === selected.character.id && i.state === 'approved'
      );
      if (!approvedIntegration) {
        throw makeError(409, 'INTEGRATION_NOT_APPROVED', 'Only approved character integrations may enter a session baseline.');
      }
    } else {
      // Allow unapproved fallback ONLY when explicitly confirmed for a legacy character
      const confirmedLegacy = selected.candidateType === 'legacy_character' && confirmLegacyBaseline;
      if (!confirmedLegacy) {
        throw makeError(
          409,
          'APPROVAL_REQUIRED',
          'An approved character integration (or explicit confirmLegacyBaseline for legacy characters) is required.'
        );
      }
    }

    const excerptKeywords = [
      selected.character.identity.displayName,
      ...(canonContext.locations || []).map((l) => l.name),
      ...(canonContext.characters || []).map((c) => c.name),
      openingAnchor || ''
    ].filter(Boolean);

    const frozenExcerpts = await getDocumentExcerpts(this.narrativeService.store, packId, {
      query: [
        canonContext.opening?.scenario || '',
        canonContext.opening?.startingContext || '',
        approvedIntegration?.output?.initialSituation || ''
      ].join(' '),
      keywords: excerptKeywords,
      maxBytes: 12 * 1024,
      maxExcerpts: 6
    });

    const providerHint = this.providerOrchestrator?.configStore
      ? (() => {
          const snap = this.providerOrchestrator.configStore.getSnapshot();
          const pid = snap.activeProviderId;
          return { providerId: pid, modelId: snap.providers[pid]?.modelId || '' };
        })()
      : null;

    const sessionId = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const baseline = buildFrozenBaseline({
      sessionId,
      pack,
      canonContext,
      selectedCharacter: selected.character,
      approvedIntegration,
      frozenExcerpts,
      draftId,
      language: language || 'en',
      openingAnchor,
      promptBudgetBytes: clampPromptBudget(input.promptBudgetBytes ?? DEFAULT_PROMPT_BUDGET_BYTES),
      providerHint
    });

    const metadata = buildInitialMetadata({
      sessionId,
      title: input.title,
      baseline,
      autoSummarize: input.autoSummarize === true,
      autoSummarizeInterval: input.autoSummarizeInterval ?? DEFAULT_AUTO_SUMMARIZE_INTERVAL
    });
    const initialState = buildInitialStoryState(baseline);

    await this.sessionsStore.createSessionFiles({ sessionId, baseline, metadata, initialState });
    return { session: baseline, metadata, state: initialState, turns: [], summaries: [] };
  }

  async get(sessionId, { offset = 0, limit = 100 } = {}) {
    const loaded = await this.sessionsStore.withSessionLock(sessionId, () =>
      this.sessionsStore.loadAndReconcile(sessionId)
    );
    if (!loaded.found) {
      throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    if (!loaded.valid) {
      throw makeError(422, 'CORRUPT_SESSION', loaded.error || `Session "${sessionId}" is unreadable.`);
    }
    const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const safeLimit = Number.isInteger(limit) && limit > 0 && limit <= 200 ? limit : 100;
    const page = loaded.activeTurns.slice(safeOffset, safeOffset + safeLimit);
    return {
      session: loaded.baseline,
      metadata: loaded.metadata,
      state: loaded.state,
      turns: page,
      totalTurns: loaded.activeTurns.length,
      summaries: loaded.summaries,
      invalidatedSummariesCount: loaded.invalidatedSummaries.length,
      historyRevision: loaded.historyRevision,
      recovered: loaded.recovered,
      warnings: loaded.warnings
    };
  }

  async update(sessionId, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw makeError(400, 'INVALID_INPUT', 'Session update payload must be a JSON object.');
    }
    return this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.found) throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');

      const nextMeta = { ...loaded.metadata };
      let metaChanged = false;
      if (patch.title !== undefined) {
        const cleanTitle = cleanStoryText(patch.title, 120);
        if (!cleanTitle) throw makeError(400, 'INVALID_INPUT', 'Session title cannot be empty.');
        nextMeta.title = cleanTitle;
        metaChanged = true;
      }
      if (patch.status !== undefined) {
        if (!SESSION_STATUSES.has(patch.status)) {
          throw makeError(400, 'INVALID_INPUT', 'status must be "active", "paused", or "archived".');
        }
        nextMeta.status = patch.status;
        metaChanged = true;
      }
      if (patch.autoSummarize !== undefined) {
        if (typeof patch.autoSummarize !== 'boolean') {
          throw makeError(400, 'INVALID_INPUT', 'autoSummarize must be a boolean.');
        }
        nextMeta.autoSummarize = patch.autoSummarize;
        metaChanged = true;
      }
      if (patch.autoSummarizeInterval !== undefined) {
        if (!Number.isInteger(patch.autoSummarizeInterval) || patch.autoSummarizeInterval < 4 || patch.autoSummarizeInterval > 50) {
          throw makeError(400, 'INVALID_INPUT', 'autoSummarizeInterval must be an integer between 4 and 50.');
        }
        nextMeta.autoSummarizeInterval = patch.autoSummarizeInterval;
        metaChanged = true;
      }

      let nextState = loaded.state;
      let appliedWarnings = [];
      let nextHistoryRevision = loaded.historyRevision;
      if (patch.stateCorrection && typeof patch.stateCorrection === 'object') {
        const reason = typeof patch.correctionReason === 'string' ? patch.correctionReason : 'Manual edit by player.';
        const res = validateAndApplyStateDelta(loaded.state, patch.stateCorrection, {
          seq: loaded.lastSeq + 1,
          source: 'manual_correction',
          reason
        });
        if (Object.keys(res.appliedDelta).length > 0) {
          const corrRecord = await this.sessionsStore.appendTurn(sessionId, {
            schemaVersion: TURN_SCHEMA_VERSION,
            recordType: 'state_correction',
            appliedStateDelta: res.appliedDelta,
            reason: cleanStoryText(reason, 240)
          });
          nextHistoryRevision = loaded.historyRevision + 1;
          res.nextState.lastSeq = corrRecord.seq;
          res.nextState.turnCount = loaded.activeTurns.length;
          res.nextState.historyRevision = nextHistoryRevision;
          res.nextState.activeLastTurnId = loaded.activeLastTurnId;
          nextMeta.lastSeq = corrRecord.seq;
          nextMeta.turnCount = loaded.activeTurns.length;
          nextMeta.historyRevision = nextHistoryRevision;
          nextMeta.activeLastTurnId = loaded.activeLastTurnId;
          metaChanged = true;
        }
        nextState = await this.sessionsStore.writeState(sessionId, res.nextState);
        appliedWarnings = res.warnings;
      }

      const savedMeta = metaChanged ? await this.sessionsStore.writeMetadata(sessionId, nextMeta) : loaded.metadata;
      return { metadata: savedMeta, state: nextState, warnings: appliedWarnings };
    });
  }

  async delete(sessionId, { confirmed = false } = {}) {
    if (!confirmed) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm=true) is required.');
    }
    return this.sessionsStore.withSessionLock(sessionId, async () => {
      const removed = await this.sessionsStore.deleteSession(sessionId);
      if (!removed) {
        throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      return { deleted: true, sessionId };
    });
  }

  /**
   * Resolve combined excerpts: start with live sidecar matches if original pack still exists,
   * otherwise fall back deterministically to the session's immutable frozenExcerpts.
   */
  async _selectExcerptsForTurn(baseline, state, playerInput) {
    const keywords = [
      baseline.frozenCharacter.displayName,
      state.currentLocation || '',
      ...(state.presentCharacters || [])
    ].filter(Boolean);

    try {
      const live = await getDocumentExcerpts(this.narrativeService.store, baseline.source.packId, {
        query: playerInput,
        keywords,
        maxBytes: 10 * 1024,
        maxExcerpts: 4
      });
      if (live.length > 0) return live;
    } catch {
      // Original pack may have been deleted or modified — frozenExcerpts keep the session reproducible!
    }
    return Array.isArray(baseline.frozenExcerpts) ? baseline.frozenExcerpts : [];
  }

  _requireProvider() {
    if (!this.providerOrchestrator) {
      throw makeError(501, 'PROVIDER_NOT_CONFIGURED', 'No provider orchestrator is configured.');
    }
    return this.providerOrchestrator;
  }

  /**
   * Shared opening pipeline backing both non-streaming `generateOpening()` and
   * streaming `generateOpeningStream()` (M6.3). Zero duplication of validation or commit.
   */
  async _runOpeningPipeline(sessionId, input = {}, { stream = false, signal = null, onEvent = () => {} } = {}) {
    const customOpening = typeof input?.customOpening === 'string' ? cleanStoryText(input.customOpening, 12000) : '';
    const idempotencyKey = typeof input?.idempotencyKey === 'string' && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 120)
      : 'opening_default';

    // Phase 1: snapshot & idempotency check
    const phase1 = await this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.found) throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');
      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Cannot start an opening scene in an archived session.');
      }

      const existing = loaded.activeTurns.find((t) => t.mode === 'opening' || t.idempotencyKey === idempotencyKey);
      if (existing) {
        return { deduplicated: true, turn: existing, state: loaded.state, metadata: loaded.metadata };
      }

      if (customOpening) {
        const turnId = `turn_${crypto.randomUUID().slice(0, 12)}`;
        const turnRecord = await this.sessionsStore.appendTurn(sessionId, {
          schemaVersion: TURN_SCHEMA_VERSION,
          recordType: 'turn',
          turnId,
          idempotencyKey,
          mode: 'opening',
          resolvedMode: 'opening',
          parseMode: 'manual',
          playerInput: '',
          narration: customOpening,
          dialogue: [],
          appliedStateDelta: { currentScene: customOpening.slice(0, 500) },
          significantEvents: [],
          continuityNotes: [],
          warnings: [],
          providerMeta: null
        });
        const deltaRes = validateAndApplyStateDelta(loaded.state, { currentScene: customOpening.slice(0, 500) }, {
          seq: turnRecord.seq,
          source: 'turn_delta'
        });
        deltaRes.nextState.lastSeq = turnRecord.seq;
        deltaRes.nextState.turnCount = loaded.activeTurns.length + 1;
        deltaRes.nextState.historyRevision = loaded.historyRevision + 1;
        deltaRes.nextState.activeLastTurnId = turnRecord.turnId;
        const nextState = await this.sessionsStore.writeState(sessionId, deltaRes.nextState);
        const nextMeta = await this.sessionsStore.writeMetadata(sessionId, {
          ...loaded.metadata,
          openingGenerated: true,
          turnCount: nextState.turnCount,
          lastSeq: turnRecord.seq,
          historyRevision: loaded.historyRevision + 1,
          activeLastTurnId: turnRecord.turnId,
          lastTurnAt: turnRecord.ts
        });
        return { completed: true, deduplicated: false, turn: turnRecord, state: nextState, metadata: nextMeta };
      }

      const excerpts = await this._selectExcerptsForTurn(loaded.baseline, loaded.state, loaded.baseline.frozenWorld.opening?.scenario || '');
      const prompt = buildNarrativePrompt({
        baseline: loaded.baseline,
        state: loaded.state,
        recentTurns: [],
        summaries: loaded.summaries,
        excerpts,
        mode: 'opening',
        playerInput: 'Begin the story with an engaging, playable opening scene.',
        budgetBytes: loaded.baseline.config.promptBudgetBytes
      });
      return {
        completed: false,
        capturedLastSeq: loaded.lastSeq,
        capturedHistoryRevision: loaded.historyRevision,
        capturedActiveLastTurnId: loaded.activeLastTurnId,
        prompt
      };
    });

    if (phase1.deduplicated || phase1.completed) {
      const result = {
        turn: phase1.turn,
        state: phase1.state,
        metadata: phase1.metadata,
        deduplicated: Boolean(phase1.deduplicated),
        deliveryMode: 'manual'
      };
      if (stream) {
        onEvent({ type: 'generation_started', requestId: `req_open_${crypto.randomUUID().slice(0, 8)}`, mode: 'opening', deliveryMode: 'manual', providerId: null, modelId: null });
        onEvent({ type: 'generation_completed', ...result, usage: null });
      }
      return result;
    }

    // Network call outside session lock
    const orchestrator = this._requireProvider();
    const requestId = `req_open_${crypto.randomUUID().slice(0, 12)}`;
    const extractor = stream ? createNarrativeStreamExtractor() : null;
    let deliveryMode = 'non_streaming';

    const gen = stream
      ? await orchestrator.executeStructuredStream({
          requestId,
          task: 'narrative_opening',
          prompt: phase1.prompt,
          parseOutput: (rawText) => parseNarrativeTurnOutput(rawText),
          signal,
          onEvent: (evt) => {
            if (evt.type === 'start') {
              deliveryMode = evt.deliveryMode;
              onEvent({
                type: 'generation_started',
                requestId: evt.requestId,
                mode: 'opening',
                deliveryMode: evt.deliveryMode,
                providerId: evt.providerId,
                modelId: evt.modelId
              });
            } else if (evt.type === 'text_delta') {
              const safeText = extractor.push(evt.text);
              if (safeText) onEvent({ type: 'text_delta', text: safeText });
            } else if (evt.type === 'warning') {
              onEvent({ type: 'generation_warning', message: evt.message });
            }
          }
        })
      : await orchestrator.executeStructured({
          requestId,
          task: 'narrative_opening',
          prompt: phase1.prompt,
          parseOutput: (rawText) => parseNarrativeTurnOutput(rawText),
          signal
        });

    if (extractor && !signal?.aborted) {
      const tail = extractor.finish();
      if (tail) onEvent({ type: 'text_delta', text: tail });
    }

    // Phase 2: commit linearization boundary — cancellation wins if aborted before durable append begins.
    const committed = await this.sessionsStore.withSessionLock(sessionId, async () => {
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Opening generation was cancelled before commit.');
      }
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');
      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Cannot start an opening scene in an archived session.');
      }
      const existing = loaded.activeTurns.find((t) => t.mode === 'opening' || t.idempotencyKey === idempotencyKey);
      if (existing) {
        return { turn: existing, state: loaded.state, metadata: loaded.metadata, deduplicated: true, deliveryMode };
      }
      if (
        loaded.historyRevision !== phase1.capturedHistoryRevision ||
        loaded.activeLastTurnId !== phase1.capturedActiveLastTurnId
      ) {
        throw makeError(409, 'SEQUENCE_CONFLICT', 'Session changed while generating opening. Please retry.');
      }

      const deltaRes = validateAndApplyStateDelta(loaded.state, gen.output.proposedStateDelta, {
        seq: loaded.lastSeq + 1,
        source: 'turn_delta'
      });
      const turnId = `turn_${crypto.randomUUID().slice(0, 12)}`;
      // Final synchronous cancellation check immediately before durable append (zero intervening await).
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Opening generation was cancelled before durable commit.');
      }
      const turnRecord = await this.sessionsStore.appendTurn(sessionId, {
        schemaVersion: TURN_SCHEMA_VERSION,
        recordType: 'turn',
        turnId,
        idempotencyKey,
        mode: 'opening',
        resolvedMode: 'opening',
        parseMode: gen.output.parseMode,
        playerInput: '',
        narration: gen.output.narration,
        dialogue: gen.output.dialogue,
        appliedStateDelta: deltaRes.appliedDelta,
        significantEvents: gen.output.significantEvents,
        continuityNotes: gen.output.continuityNotes,
        warnings: [...(gen.meta?.warnings || []), ...deltaRes.warnings],
        providerMeta: {
          providerId: gen.meta.providerId,
          modelId: gen.meta.modelId,
          deliveryMode: gen.deliveryMode || deliveryMode,
          usage: gen.meta.usage,
          latencyMs: gen.meta.latencyMs,
          diagnostics: phase1.prompt.diagnostics
        }
      });

      deltaRes.nextState.lastSeq = turnRecord.seq;
      deltaRes.nextState.turnCount = loaded.activeTurns.length + 1;
      deltaRes.nextState.historyRevision = loaded.historyRevision + 1;
      deltaRes.nextState.activeLastTurnId = turnRecord.turnId;
      const nextState = await this.sessionsStore.writeState(sessionId, deltaRes.nextState);
      const nextMeta = await this.sessionsStore.writeMetadata(sessionId, {
        ...loaded.metadata,
        openingGenerated: true,
        turnCount: nextState.turnCount,
        lastSeq: turnRecord.seq,
        historyRevision: loaded.historyRevision + 1,
        activeLastTurnId: turnRecord.turnId,
        lastTurnAt: turnRecord.ts
      });

      return { turn: turnRecord, state: nextState, metadata: nextMeta, deduplicated: false, deliveryMode: gen.deliveryMode || deliveryMode };
    });

    if (stream) {
      onEvent({
        type: 'generation_completed',
        ...committed,
        usage: gen.meta?.usage || null
      });
    }
    return committed;
  }

  /**
   * Generate or set the session opening scene (idempotent — never runs automatically on draft creation).
   */
  async generateOpening(sessionId, input = {}, signal = null) {
    return this._runOpeningPipeline(sessionId, input, { stream: false, signal });
  }

  /**
   * Stream the session opening scene using the shared authoritative pipeline (M6.3).
   */
  async generateOpeningStream(sessionId, input = {}, { signal = null, onEvent = () => {} } = {}) {
    return this._runOpeningPipeline(sessionId, input, { stream: true, signal, onEvent });
  }

  /**
   * Shared turn execution pipeline backing both `submitTurn()` and `submitTurnStream()` (M6.3).
   */
  async _runTurnPipeline(sessionId, input, { stream = false, signal = null, onEvent = () => {} } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw makeError(400, 'INVALID_INPUT', 'Turn payload must be a JSON object.');
    }
    const mode = String(input.mode || 'do').toLowerCase();
    if (!INPUT_MODES.has(mode) || mode === 'opening') {
      throw makeError(400, 'INVALID_MODE', 'mode must be "say", "do", "event", or "freeform".');
    }
    const playerInput = cleanStoryText(input.input || '', 4000);
    if (!playerInput) {
      throw makeError(400, 'MISSING_PLAYER_INPUT', 'Player input cannot be empty.');
    }
    const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 120)
      : `turn_${crypto.randomUUID()}`;
    const expectedLastSeq = Number.isInteger(input.expectedLastSeq) ? input.expectedLastSeq : null;

    // Phase 1: validate, deduplicate, build prompt, release lock before network I/O
    const phase1 = await this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.found) throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');

      const dup = loaded.activeTurns.find((t) => t.idempotencyKey === idempotencyKey) ||
        loaded.rawTurns.find((t) => (t.recordType === 'turn' || !t.recordType) && t.idempotencyKey === idempotencyKey);
      if (dup) {
        return { deduplicated: true, turn: dup, state: loaded.state, metadata: loaded.metadata };
      }
      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Archived sessions are read-only. Re-open the session to continue.');
      }
      if (expectedLastSeq !== null && loaded.lastSeq !== expectedLastSeq) {
        throw makeError(
          409,
          'SEQUENCE_CONFLICT',
          `Session advanced from seq ${expectedLastSeq} to ${loaded.lastSeq}. Refresh before submitting.`
        );
      }

      const excerpts = await this._selectExcerptsForTurn(loaded.baseline, loaded.state, playerInput);
      const latestSummary = loaded.summaries.length > 0 ? loaded.summaries[loaded.summaries.length - 1] : null;
      const turnsForPrompt = latestSummary
        ? loaded.activeTurns.filter((t) => t.seq > (latestSummary.coveredSeqRange?.endSeq || 0) - 2)
        : loaded.activeTurns;

      const prompt = buildNarrativePrompt({
        baseline: loaded.baseline,
        state: loaded.state,
        recentTurns: turnsForPrompt,
        summaries: loaded.summaries,
        excerpts,
        mode,
        playerInput,
        budgetBytes: loaded.baseline.config.promptBudgetBytes
      });

      return {
        deduplicated: false,
        capturedLastSeq: loaded.lastSeq,
        capturedHistoryRevision: loaded.historyRevision,
        capturedActiveLastTurnId: loaded.activeLastTurnId,
        prompt
      };
    });

    if (phase1.deduplicated) {
      const result = { turn: phase1.turn, state: phase1.state, metadata: phase1.metadata, deduplicated: true, deliveryMode: 'deduplicated' };
      if (stream) {
        onEvent({ type: 'generation_started', requestId: `req_turn_${crypto.randomUUID().slice(0, 8)}`, mode, deliveryMode: 'deduplicated', providerId: null, modelId: null });
        onEvent({ type: 'generation_completed', ...result, usage: null });
      }
      return result;
    }

    // Network call strictly OUTSIDE session lock
    const orchestrator = this._requireProvider();
    const requestId = `req_turn_${crypto.randomUUID().slice(0, 12)}`;
    const extractor = stream ? createNarrativeStreamExtractor() : null;
    let deliveryMode = 'non_streaming';

    const gen = stream
      ? await orchestrator.executeStructuredStream({
          requestId,
          task: `narrative_turn_${mode}`,
          prompt: phase1.prompt,
          parseOutput: (rawText) => parseNarrativeTurnOutput(rawText),
          signal,
          onEvent: (evt) => {
            if (evt.type === 'start') {
              deliveryMode = evt.deliveryMode;
              onEvent({
                type: 'generation_started',
                requestId: evt.requestId,
                mode,
                deliveryMode: evt.deliveryMode,
                providerId: evt.providerId,
                modelId: evt.modelId
              });
            } else if (evt.type === 'text_delta') {
              const safeText = extractor.push(evt.text);
              if (safeText) onEvent({ type: 'text_delta', text: safeText });
            } else if (evt.type === 'warning') {
              onEvent({ type: 'generation_warning', message: evt.message });
            }
          }
        })
      : await orchestrator.executeStructured({
          requestId,
          task: `narrative_turn_${mode}`,
          prompt: phase1.prompt,
          parseOutput: (rawText) => parseNarrativeTurnOutput(rawText),
          signal
        });

    if (extractor && !signal?.aborted) {
      const tail = extractor.finish();
      if (tail) onEvent({ type: 'text_delta', text: tail });
    }

    // Phase 2: commit linearization boundary — cancellation wins if aborted before durable append begins.
    const committed = await this.sessionsStore.withSessionLock(sessionId, async () => {
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Turn generation was cancelled before commit.');
      }
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');
      const dup = loaded.activeTurns.find((t) => t.idempotencyKey === idempotencyKey) ||
        loaded.rawTurns.find((t) => (t.recordType === 'turn' || !t.recordType) && t.idempotencyKey === idempotencyKey);
      if (dup) {
        return { turn: dup, state: loaded.state, metadata: loaded.metadata, deduplicated: true, deliveryMode };
      }
      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Session was archived while generating this turn.');
      }
      if (
        loaded.historyRevision !== phase1.capturedHistoryRevision ||
        loaded.activeLastTurnId !== phase1.capturedActiveLastTurnId
      ) {
        throw makeError(409, 'SEQUENCE_CONFLICT', 'Session changed while generating this turn. Retry with current state.');
      }

      const deltaRes = validateAndApplyStateDelta(loaded.state, gen.output.proposedStateDelta, {
        seq: loaded.lastSeq + 1,
        source: 'turn_delta'
      });

      const turnId = `turn_${crypto.randomUUID().slice(0, 12)}`;
      // Final synchronous cancellation check immediately before durable append (zero intervening await).
      if (signal?.aborted) {
        throw makeError(499, 'REQUEST_CANCELLED', 'Turn generation was cancelled before durable commit.');
      }
      const turnRecord = await this.sessionsStore.appendTurn(sessionId, {
        schemaVersion: TURN_SCHEMA_VERSION,
        recordType: 'turn',
        turnId,
        idempotencyKey,
        mode,
        resolvedMode: mode === 'freeform' ? (gen.output.inferredMode || 'freeform') : mode,
        parseMode: gen.output.parseMode,
        playerInput,
        narration: gen.output.narration,
        dialogue: gen.output.dialogue,
        appliedStateDelta: deltaRes.appliedDelta,
        significantEvents: gen.output.significantEvents,
        continuityNotes: gen.output.continuityNotes,
        warnings: [...(gen.meta?.warnings || []), ...deltaRes.warnings],
        providerMeta: {
          providerId: gen.meta.providerId,
          modelId: gen.meta.modelId,
          deliveryMode: gen.deliveryMode || deliveryMode,
          usage: gen.meta.usage,
          latencyMs: gen.meta.latencyMs,
          diagnostics: phase1.prompt.diagnostics
        }
      });

      deltaRes.nextState.lastSeq = turnRecord.seq;
      deltaRes.nextState.turnCount = loaded.activeTurns.length + 1;
      deltaRes.nextState.historyRevision = loaded.historyRevision + 1;
      deltaRes.nextState.activeLastTurnId = turnRecord.turnId;
      const nextState = await this.sessionsStore.writeState(sessionId, deltaRes.nextState);
      const nextMeta = await this.sessionsStore.writeMetadata(sessionId, {
        ...loaded.metadata,
        turnCount: nextState.turnCount,
        lastSeq: turnRecord.seq,
        historyRevision: loaded.historyRevision + 1,
        activeLastTurnId: turnRecord.turnId,
        lastTurnAt: turnRecord.ts
      });

      const unsummarizedCount = nextMeta.lastSeq - (nextMeta.lastSummarizedSeq || 0);
      const shouldAutoSummarize = Boolean(
        nextMeta.autoSummarize &&
        unsummarizedCount >= (nextMeta.autoSummarizeInterval || 12) + 2
      );

      return {
        turn: turnRecord,
        state: nextState,
        metadata: nextMeta,
        deduplicated: false,
        deliveryMode: gen.deliveryMode || deliveryMode,
        shouldAutoSummarize
      };
    });

    // Opt-in non-blocking background auto-summarization (disabled by default)
    if (committed.shouldAutoSummarize) {
      this.summarize(sessionId, { keepRecentTurns: 2 }).catch((err) => {
        this.logger?.warn('Opt-in auto-summarization failed (non-blocking)', { sessionId, errorCode: err?.code });
      });
    }

    const result = {
      turn: committed.turn,
      state: committed.state,
      metadata: committed.metadata,
      deduplicated: Boolean(committed.deduplicated),
      deliveryMode: committed.deliveryMode
    };
    if (stream) {
      onEvent({
        type: 'generation_completed',
        ...result,
        usage: gen.meta?.usage || null
      });
    }
    return result;
  }

  /**
   * Execute a player narrative turn (`say`, `do`, `event`, or `freeform`) with two-phase
   * locking, idempotency deduplication, optimistic sequence checking, and zero mutation on failure.
   */
  async submitTurn(sessionId, input, signal = null) {
    return this._runTurnPipeline(sessionId, input, { stream: false, signal });
  }

  /**
   * Stream a player narrative turn (`say`, `do`, `event`, or `freeform`) through the shared
   * authoritative pipeline (M6.3). Never commits partial output.
   */
  async submitTurnStream(sessionId, input, { signal = null, onEvent = () => {} } = {}) {
    return this._runTurnPipeline(sessionId, input, { stream: true, signal, onEvent });
  }

  /**
   * M7.2 — Isolated Response Previewer.
   *
   * Generates a proposed AI narrative turn against the session's current snapshot and runs
   * the authoritative parser + dry-run state-delta validation on a cloned copy of state.
   * NEVER appends to `turns.jsonl`, NEVER writes `state.json`/`metadata.json`,
   * NEVER bumps `historyRevision`, and NEVER invalidates summaries.
   */
  async previewTurn(sessionId, input = {}, signal = null) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw makeError(400, 'INVALID_INPUT', 'Preview payload must be a JSON object.');
    }
    const mode = String(input.mode || 'do').toLowerCase();
    if (!INPUT_MODES.has(mode)) {
      throw makeError(400, 'INVALID_MODE', 'mode must be "opening", "say", "do", "event", or "freeform".');
    }
    const rawInput = cleanStoryText(input.input || '', 4000);
    if (mode !== 'opening' && !rawInput) {
      throw makeError(400, 'MISSING_PLAYER_INPUT', 'Player input cannot be empty for non-opening previews.');
    }
    const playerInput = mode === 'opening' && !rawInput
      ? 'Begin the story with an engaging, playable opening scene.'
      : rawInput;

    // Read-only Phase 1 snapshot under lock
    const snapshot = await this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.found) throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');

      const excerpts = await this._selectExcerptsForTurn(loaded.baseline, loaded.state, playerInput);
      const latestSummary = loaded.summaries.length > 0 ? loaded.summaries[loaded.summaries.length - 1] : null;
      const turnsForPrompt = mode === 'opening'
        ? []
        : latestSummary
          ? loaded.activeTurns.filter((t) => t.seq > (latestSummary.coveredSeqRange?.endSeq || 0) - 2)
          : loaded.activeTurns;

      const prompt = buildNarrativePrompt({
        baseline: loaded.baseline,
        state: loaded.state,
        recentTurns: turnsForPrompt,
        summaries: loaded.summaries,
        excerpts,
        mode,
        playerInput,
        budgetBytes: loaded.baseline.config.promptBudgetBytes
      });

      return {
        prompt,
        stateClone: JSON.parse(JSON.stringify(loaded.state)),
        baseSeq: loaded.lastSeq,
        historyRevision: loaded.historyRevision
      };
    });

    const orchestrator = this._requireProvider();
    const requestId = `req_preview_${crypto.randomUUID().slice(0, 12)}`;
    const gen = await orchestrator.executeStructured({
      requestId,
      task: `narrative_preview_${mode}`,
      prompt: snapshot.prompt,
      parseOutput: (rawText) => parseNarrativeTurnOutput(rawText),
      signal
    });

    // Dry-run delta validation strictly on cloned state — ZERO writes!
    const deltaRes = validateAndApplyStateDelta(snapshot.stateClone, gen.output.proposedStateDelta, {
      seq: snapshot.baseSeq + 1,
      source: 'turn_delta'
    });

    return {
      committed: false,
      previewOnly: true,
      sessionId,
      baseSeq: snapshot.baseSeq,
      historyRevision: snapshot.historyRevision,
      mode,
      playerInput: mode === 'opening' ? rawInput : playerInput,
      parseMode: gen.output.parseMode,
      inferredMode: gen.output.inferredMode,
      narration: gen.output.narration,
      dialogue: gen.output.dialogue,
      proposedStateDelta: deltaRes.appliedDelta,
      significantEvents: gen.output.significantEvents,
      continuityNotes: gen.output.continuityNotes,
      warnings: [...(gen.meta?.warnings || []), ...deltaRes.warnings],
      providerMeta: {
        providerId: gen.meta.providerId,
        modelId: gen.meta.modelId,
        finishReason: gen.meta.finishReason,
        usage: gen.meta.usage,
        latencyMs: gen.meta.latencyMs,
        diagnostics: snapshot.prompt.diagnostics
      }
    };
  }

  /**
   * Regenerate the latest active turn against exact pre-turn state S(n-1), committing
   * the replacement turn with `replacesTurnId` as the single atomic commit point before
   * appending `turn_superseded` and invalidating any affected continuity summaries (M5.5).
   *
   * @param {string} sessionId
   * @param {AbortSignal | { idempotencyKey?: string, expectedLastSeq?: number, signal?: AbortSignal } | null} [optionsOrSignal]
   */
  async regenerateLastTurn(sessionId, optionsOrSignal = null) {
    const isSignal = optionsOrSignal && typeof optionsOrSignal === 'object' && 'aborted' in optionsOrSignal;
    const opts = isSignal ? { signal: optionsOrSignal } : (optionsOrSignal && typeof optionsOrSignal === 'object' ? optionsOrSignal : {});
    const signal = opts.signal || null;
    const expectedLastSeq = Number.isInteger(opts.expectedLastSeq) ? opts.expectedLastSeq : null;
    const requestedKey = typeof opts.idempotencyKey === 'string' && opts.idempotencyKey.trim()
      ? opts.idempotencyKey.trim().slice(0, 120)
      : null;

    const phase1 = await this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.found) throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');

      if (requestedKey) {
        const existing = loaded.rawTurns.find(
          (r) => r && (r.recordType === 'turn' || !r.recordType) && r.idempotencyKey === requestedKey
        );
        if (existing) {
          return {
            deduplicated: true,
            turn: existing,
            supersededTurnId: existing.replacesTurnId || existing.regeneratedFromTurnId || null,
            state: loaded.state,
            metadata: loaded.metadata,
            invalidatedSummaryIds: []
          };
        }
      }

      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Cannot regenerate turns in an archived session.');
      }
      if (loaded.activeTurns.length === 0) {
        throw makeError(400, 'NO_TURNS', 'No turn exists to regenerate.');
      }
      if (expectedLastSeq !== null && loaded.lastSeq !== expectedLastSeq) {
        throw makeError(
          409,
          'SEQUENCE_CONFLICT',
          `Session advanced from seq ${expectedLastSeq} to ${loaded.lastSeq}. Refresh before regenerating.`
        );
      }

      const target = loaded.activeTurns[loaded.activeTurns.length - 1];
      const priorTurns = loaded.activeTurns.slice(0, -1);
      // Match computeTurnHistory/reconstructStateFromHistory identically: drop only the target turn
      // while preserving all prior active turns and explicit manual state_correction records.
      const priorReplayable = loaded.replayableRecords.filter((r) => r.turnId !== target.turnId);
      const preTurnState = reconstructStateFromHistory(loaded.baseline, priorReplayable);

      // Exclude any continuity summary covering the target turn AND its transitive dependents.
      const directlyCoveredIds = loaded.summaries
        .filter((s) => {
          if (Array.isArray(s.provenance?.turnIds) && s.provenance.turnIds.length > 0) {
            return s.provenance.turnIds.includes(target.turnId);
          }
          return (s.coveredSeqRange?.endSeq || 0) >= target.seq;
        })
        .map((s) => s.summaryId);
      const excludedSummaryIds = new Set(
        this.sessionsStore.collectTransitiveDependents(loaded.summaries, directlyCoveredIds)
      );
      const priorSummaries = loaded.summaries.filter((s) => !excludedSummaryIds.has(s.summaryId));

      const excerpts = await this._selectExcerptsForTurn(loaded.baseline, preTurnState, target.playerInput || '');
      const prompt = buildNarrativePrompt({
        baseline: loaded.baseline,
        state: preTurnState,
        recentTurns: priorTurns,
        summaries: priorSummaries,
        excerpts,
        mode: target.mode,
        playerInput: target.playerInput || 'Begin the story with an engaging, playable opening scene.',
        budgetBytes: loaded.baseline.config.promptBudgetBytes
      });

      const idempotencyKey = requestedKey || `regen_${target.turnId}_${crypto.randomUUID().slice(0, 8)}`;

      // Record diagnostic intent marker (ignored for active turns/state on recovery).
      await this.sessionsStore.appendTurn(sessionId, {
        recordType: 'regen_intent',
        targetTurnId: target.turnId,
        idempotencyKey,
        reason: 'Regenerate requested by player.'
      });

      return {
        deduplicated: false,
        target,
        idempotencyKey,
        capturedHistoryRevision: loaded.historyRevision,
        capturedActiveLastTurnId: target.turnId,
        prompt
      };
    });

    if (phase1.deduplicated) {
      return {
        turn: phase1.turn,
        supersededTurnId: phase1.supersededTurnId,
        state: phase1.state,
        metadata: phase1.metadata,
        invalidatedSummaryIds: phase1.invalidatedSummaryIds,
        deduplicated: true
      };
    }

    const orchestrator = this._requireProvider();
    const gen = await orchestrator.executeStructured({
      requestId: `req_regen_${crypto.randomUUID().slice(0, 12)}`,
      task: `narrative_regenerate_${phase1.target.mode}`,
      prompt: phase1.prompt,
      parseOutput: (rawText) => parseNarrativeTurnOutput(rawText),
      signal
    });

    return this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');

      if (requestedKey) {
        const existing = loaded.rawTurns.find(
          (r) => r && (r.recordType === 'turn' || !r.recordType) && r.idempotencyKey === requestedKey
        );
        if (existing) {
          return {
            turn: existing,
            supersededTurnId: existing.replacesTurnId || existing.regeneratedFromTurnId || null,
            state: loaded.state,
            metadata: loaded.metadata,
            invalidatedSummaryIds: [],
            deduplicated: true
          };
        }
      }

      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Session was archived while regenerating.');
      }
      if (
        loaded.historyRevision !== phase1.capturedHistoryRevision ||
        loaded.activeLastTurnId !== phase1.capturedActiveLastTurnId
      ) {
        throw makeError(409, 'SEQUENCE_CONFLICT', 'Session changed while regenerating. Please retry.');
      }

      // Compute exact pre-turn state S(n-1) strictly without the superseded turn T(n).
      const priorReplayable = loaded.replayableRecords.filter((r) => r.turnId !== phase1.target.turnId);
      const preTurnState = reconstructStateFromHistory(loaded.baseline, priorReplayable);

      const replacementSeq = loaded.lastSeq + 1;
      const deltaRes = validateAndApplyStateDelta(preTurnState, gen.output.proposedStateDelta, {
        seq: replacementSeq,
        source: 'turn_delta'
      });

      const turnId = `turn_${crypto.randomUUID().slice(0, 12)}`;
      // SINGLE ATOMIC COMMIT POINT: write replacement turn carrying `replacesTurnId` FIRST.
      const turnRecord = await this.sessionsStore.appendTurn(sessionId, {
        schemaVersion: TURN_SCHEMA_VERSION,
        recordType: 'turn',
        turnId,
        idempotencyKey: phase1.idempotencyKey,
        replacesTurnId: phase1.target.turnId,
        regeneratedFromTurnId: phase1.target.turnId,
        mode: phase1.target.mode,
        resolvedMode: phase1.target.mode === 'freeform' ? (gen.output.inferredMode || 'freeform') : phase1.target.mode,
        parseMode: gen.output.parseMode,
        playerInput: phase1.target.playerInput,
        narration: gen.output.narration,
        dialogue: gen.output.dialogue,
        appliedStateDelta: deltaRes.appliedDelta,
        significantEvents: gen.output.significantEvents,
        continuityNotes: gen.output.continuityNotes,
        warnings: [...(gen.meta?.warnings || []), ...deltaRes.warnings],
        providerMeta: {
          providerId: gen.meta.providerId,
          modelId: gen.meta.modelId,
          usage: gen.meta.usage,
          latencyMs: gen.meta.latencyMs,
          diagnostics: phase1.prompt.diagnostics
        }
      });

      // Explicit audit supersession marker referencing the already-durable replacement.
      const supersededRecord = await this.sessionsStore.appendTurn(sessionId, {
        recordType: 'turn_superseded',
        supersededTurnId: phase1.target.turnId,
        replacementTurnId: turnRecord.turnId,
        reason: 'Regenerated by player.'
      });

      // Invalidate any previously valid continuity summary covering the superseded turn
      // plus every summary that transitively depends on it (M5.5.1).
      const directInvalidatedIds = loaded.summaries
        .filter((s) => {
          if (Array.isArray(s.provenance?.turnIds) && s.provenance.turnIds.length > 0) {
            return s.provenance.turnIds.includes(phase1.target.turnId);
          }
          return (s.coveredSeqRange?.endSeq || 0) >= phase1.target.seq;
        })
        .map((s) => s.summaryId);
      const invalidatedSummaryIds = this.sessionsStore.collectTransitiveDependents(
        loaded.summaries,
        directInvalidatedIds
      );

      if (invalidatedSummaryIds.length > 0) {
        await this.sessionsStore.appendSummary(sessionId, {
          recordType: 'summary_invalidated',
          sessionId,
          invalidatedSummaryIds,
          directInvalidatedIds,
          supersededTurnId: phase1.target.turnId,
          replacementTurnId: turnRecord.turnId,
          reason: 'Covered turn was regenerated.'
        });
      }

      const remainingValidSummaries = loaded.summaries.filter((s) => !invalidatedSummaryIds.includes(s.summaryId));
      const nextLastSummarizedSeq = remainingValidSummaries.reduce(
        (max, s) => Math.max(max, Number.isInteger(s.coveredSeqRange?.endSeq) ? s.coveredSeqRange.endSeq : 0),
        0
      );
      const nextLastSummaryAt = remainingValidSummaries[remainingValidSummaries.length - 1]?.ts || null;

      const nextHistoryRevision = loaded.historyRevision + 1;
      deltaRes.nextState.lastSeq = supersededRecord.seq;
      deltaRes.nextState.turnCount = loaded.activeTurns.length;
      deltaRes.nextState.historyRevision = nextHistoryRevision;
      deltaRes.nextState.activeLastTurnId = turnRecord.turnId;
      const nextState = await this.sessionsStore.writeState(sessionId, deltaRes.nextState);
      const nextMeta = await this.sessionsStore.writeMetadata(sessionId, {
        ...loaded.metadata,
        turnCount: nextState.turnCount,
        lastSeq: supersededRecord.seq,
        historyRevision: nextHistoryRevision,
        activeLastTurnId: turnRecord.turnId,
        lastTurnAt: turnRecord.ts,
        lastSummarizedSeq: nextLastSummarizedSeq,
        lastSummaryAt: nextLastSummaryAt
      });

      return {
        turn: turnRecord,
        supersededTurnId: phase1.target.turnId,
        state: nextState,
        metadata: nextMeta,
        invalidatedSummaryIds,
        deduplicated: false
      };
    });
  }

  /**
   * Build deterministic history & summary snapshot identity used to reject stale
   * summarization commits in Phase 2 (M5.5.1).
   */
  _buildSummarySnapshot(loaded, dependsOnSummaryIds, coveredSeqRange) {
    const activeTurnIdsHash = canonicalSha256(loaded.activeTurns.map((t) => t.turnId));
    const validSummaryIdsHash = canonicalSha256(loaded.summaries.map((s) => s.summaryId));
    const snapshot = {
      historyRevision: loaded.historyRevision,
      activeLastTurnId: loaded.activeLastTurnId,
      activeTurnIdsHash,
      validSummaryIdsHash,
      dependsOnSummaryIds: [...dependsOnSummaryIds],
      coveredSeqRange: { ...coveredSeqRange },
      stateLastSeq: loaded.state.lastSeq || 0
    };
    return { ...snapshot, snapshotDigest: canonicalSha256(snapshot) };
  }

  /**
   * M5.4/M5.5.1 Continuity Summarization (manual baseline + opt-in auto trigger).
   * Records explicit `dependsOnSummaryIds` provenance and rejects commits generated
   * from an outdated history or summary-validity snapshot (`409 SUMMARY_SNAPSHOT_STALE`).
   * Appends into `summaries.jsonl` without ever mutating `turns.jsonl`.
   */
  async summarize(sessionId, { keepRecentTurns = 2, signal = null } = {}) {
    const safeKeep = Number.isInteger(keepRecentTurns) && keepRecentTurns >= 0 ? Math.min(8, keepRecentTurns) : 2;
    const phase1 = await this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.found) throw makeError(404, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');
      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Cannot summarize an archived session.');
      }
      if (loaded.activeTurns.length === 0) {
        throw makeError(400, 'NOTHING_TO_SUMMARIZE', 'No turns exist to summarize yet.');
      }

      const prevSummary = loaded.summaries.length > 0 ? loaded.summaries[loaded.summaries.length - 1] : null;
      const lastSummarizedSeq = prevSummary?.coveredSeqRange?.endSeq || 0;
      const eligible = safeKeep > 0 && loaded.activeTurns.length > safeKeep
        ? loaded.activeTurns.slice(0, loaded.activeTurns.length - safeKeep)
        : loaded.activeTurns;
      const unsummarized = eligible.filter((t) => t.seq > lastSummarizedSeq);

      if (unsummarized.length === 0) {
        return { skipped: true, reason: 'already_summarized', summary: prevSummary, metadata: loaded.metadata };
      }

      const dependsOnSummaryIds = prevSummary ? [prevSummary.summaryId] : [];
      const coveredSeqRange = {
        startSeq: unsummarized[0].seq,
        endSeq: unsummarized[unsummarized.length - 1].seq,
        turnCount: unsummarized.length
      };
      const snapshot = this._buildSummarySnapshot(loaded, dependsOnSummaryIds, coveredSeqRange);

      const prompt = buildSummaryPrompt({
        baseline: loaded.baseline,
        state: loaded.state,
        previousSummary: prevSummary,
        turnsToSummarize: unsummarized
      });

      return {
        skipped: false,
        prompt,
        coveredSeqRange,
        snapshot,
        provenance: {
          turnIds: unsummarized.map((t) => t.turnId),
          dependsOnSummaryIds,
          historyRevision: loaded.historyRevision,
          snapshotDigest: snapshot.snapshotDigest,
          promptVersion: SUMMARY_PROMPT_VERSION,
          contextManifestHash: prompt.contextManifestHash
        }
      };
    });

    if (phase1.skipped) {
      return { skipped: true, reason: phase1.reason, summary: phase1.summary, metadata: phase1.metadata };
    }

    const orchestrator = this._requireProvider();
    const gen = await orchestrator.executeStructured({
      requestId: `req_sum_${crypto.randomUUID().slice(0, 12)}`,
      task: 'narrative_summary',
      prompt: phase1.prompt,
      parseOutput: (rawText) => parseSummaryOutput(rawText),
      signal
    });

    return this.sessionsStore.withSessionLock(sessionId, async () => {
      const loaded = await this.sessionsStore.loadAndReconcile(sessionId);
      if (!loaded.valid) throw makeError(422, 'CORRUPT_SESSION', loaded.error || 'Session is unreadable.');
      if (loaded.metadata.status === 'archived') {
        throw makeError(409, 'SESSION_ARCHIVED', 'Session was archived while summarizing.');
      }

      // Revalidate authoritative history and summary validity strictly before append (M5.5.1).
      const currentActiveTurnIdsHash = canonicalSha256(loaded.activeTurns.map((t) => t.turnId));
      const currentValidSummaryIdsHash = canonicalSha256(loaded.summaries.map((s) => s.summaryId));
      const currentValidSummaryIdSet = new Set(loaded.summaries.map((s) => s.summaryId));
      const currentActiveTurnIdSet = new Set(loaded.activeTurns.map((t) => t.turnId));

      const missingDep = phase1.snapshot.dependsOnSummaryIds.some((id) => !currentValidSummaryIdSet.has(id));
      const missingSourceTurn = phase1.provenance.turnIds.some((id) => !currentActiveTurnIdSet.has(id));
      if (
        loaded.historyRevision !== phase1.snapshot.historyRevision ||
        loaded.activeLastTurnId !== phase1.snapshot.activeLastTurnId ||
        currentActiveTurnIdsHash !== phase1.snapshot.activeTurnIdsHash ||
        currentValidSummaryIdsHash !== phase1.snapshot.validSummaryIdsHash ||
        missingDep ||
        missingSourceTurn
      ) {
        throw makeError(
          409,
          'SUMMARY_SNAPSHOT_STALE',
          'Session history or summary validity changed while summarizing. Retry against the latest history.'
        );
      }

      const summaryId = `sum_${crypto.randomUUID().slice(0, 12)}`;
      const record = await this.sessionsStore.appendSummary(sessionId, {
        schemaVersion: SUMMARY_SCHEMA_VERSION,
        sessionId,
        summaryId,
        coveredSeqRange: phase1.coveredSeqRange,
        rollingSummary: gen.output.rollingSummary,
        importantEvents: gen.output.importantEvents,
        relationships: gen.output.relationships,
        discoveries: gen.output.discoveries,
        promises: gen.output.promises,
        unresolvedConflicts: gen.output.unresolvedConflicts,
        objectives: gen.output.objectives,
        timelineNotes: gen.output.timelineNotes,
        knowledgeChanges: gen.output.knowledgeChanges,
        provenance: phase1.provenance,
        warnings: gen.meta?.warnings || [],
        providerMeta: {
          providerId: gen.meta.providerId,
          modelId: gen.meta.modelId,
          usage: gen.meta.usage,
          latencyMs: gen.meta.latencyMs
        }
      });

      const nextLastSummarizedSeq = Math.max(
        loaded.summaries.reduce((max, s) => Math.max(max, Number.isInteger(s.coveredSeqRange?.endSeq) ? s.coveredSeqRange.endSeq : 0), 0),
        phase1.coveredSeqRange.endSeq
      );
      const nextMeta = await this.sessionsStore.writeMetadata(sessionId, {
        ...loaded.metadata,
        lastSummarizedSeq: nextLastSummarizedSeq,
        lastSummaryAt: record.ts
      });

      return { skipped: false, summary: record, metadata: nextMeta };
    });
  }
}
