import fs from 'node:fs/promises';
import { reconstructStateFromHistory } from '../sessions/schema.js';
import { writeJsonAtomic } from './atomic.js';
import { appendJsonl, readJsonl } from './jsonl.js';
import { createPackLockCoordinator } from './pack-lock.js';
import {
  PathSecurityError,
  assertNoSymlinkEscape,
  assertSafeSegment,
  ensureDir,
  resolveInside
} from './paths.js';

/**
 * Local Story Session Persistence Store (M5.1).
 *
 * Layout per session (`data/sessions/<sessionId>/`, 0700 dirs / 0600 files):
 * - session.json     (immutable frozen baseline snapshot)
 * - metadata.json    (mutable title, status, counters, settings)
 * - state.json       (authoritative mutable story state)
 * - turns.jsonl      (append-only checksummed turn log via storage/jsonl.js)
 * - summaries.jsonl  (append-only checksummed continuity summary log for M5.4)
 */

const OPEN_READ_FLAGS =
  fs.constants?.O_NOFOLLOW !== undefined
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

export class SessionsStore {
  /**
   * @param {{ sessions: string }} layout
   * @param {{ logger?: any }} [options]
   */
  constructor(layout, options = {}) {
    this.sessionsDir = layout.sessions;
    this.logger = options.logger || null;
    this.lockCoordinator = createPackLockCoordinator();
  }

  withSessionLock(sessionId, fn) {
    return this.lockCoordinator.withPackLock(sessionId, fn);
  }

  async resolveSessionDir(sessionId) {
    const safeId = assertSafeSegment(String(sessionId || ''), 'session ID');
    await ensureDir(this.sessionsDir, 0o700);
    const candidate = resolveInside(this.sessionsDir, safeId);
    return assertNoSymlinkEscape(this.sessionsDir, candidate);
  }

  async resolveSessionFile(sessionId, filename) {
    const dir = await this.resolveSessionDir(sessionId);
    const safeName = assertSafeSegment(filename, 'session file');
    const candidate = resolveInside(dir, safeName);
    return assertNoSymlinkEscape(this.sessionsDir, candidate);
  }

  async safeReadJson(filePath, label) {
    let handle;
    try {
      handle = await fs.open(filePath, OPEN_READ_FLAGS);
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return { found: true, valid: false, data: null, error: `${label} is not a regular file.` };
      }
      const parsed = JSON.parse(await handle.readFile('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { found: true, valid: false, data: null, error: `${label} must be a JSON object.` };
      }
      return { found: true, valid: true, data: parsed, error: null };
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { found: false, valid: false, data: null, error: null };
      }
      if (error && error.code === 'ELOOP') {
        throw new PathSecurityError(`Rejected symlinked ${label}.`);
      }
      return { found: true, valid: false, data: null, error: `Corrupt ${label}: invalid JSON.` };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async createSessionFiles({ sessionId, baseline, metadata, initialState }) {
    const dir = await this.resolveSessionDir(sessionId);
    await ensureDir(dir, 0o700);
    await writeJsonAtomic(resolveInside(dir, 'session.json'), baseline, { mode: 0o600, strictDirSync: true });
    await writeJsonAtomic(resolveInside(dir, 'metadata.json'), metadata, { mode: 0o600, strictDirSync: true });
    await writeJsonAtomic(resolveInside(dir, 'state.json'), initialState, { mode: 0o600, strictDirSync: true });
    return { dir };
  }

  async readBaseline(sessionId) {
    const filePath = await this.resolveSessionFile(sessionId, 'session.json');
    return this.safeReadJson(filePath, `session baseline for "${sessionId}"`);
  }

  async readMetadata(sessionId) {
    const filePath = await this.resolveSessionFile(sessionId, 'metadata.json');
    return this.safeReadJson(filePath, `session metadata for "${sessionId}"`);
  }

  async writeMetadata(sessionId, metadata) {
    const filePath = await this.resolveSessionFile(sessionId, 'metadata.json');
    const next = { ...metadata, updatedAt: new Date().toISOString() };
    await writeJsonAtomic(filePath, next, { mode: 0o600, strictDirSync: true });
    return next;
  }

  async readState(sessionId) {
    const filePath = await this.resolveSessionFile(sessionId, 'state.json');
    return this.safeReadJson(filePath, `session state for "${sessionId}"`);
  }

  async writeState(sessionId, state) {
    const filePath = await this.resolveSessionFile(sessionId, 'state.json');
    const next = { ...state, updatedAt: new Date().toISOString() };
    await writeJsonAtomic(filePath, next, { mode: 0o600, strictDirSync: true });
    return next;
  }

  async readTurns(sessionId) {
    const filePath = await this.resolveSessionFile(sessionId, 'turns.jsonl');
    return readJsonl(filePath, { recover: true, verifyChecksums: true });
  }

  async appendTurn(sessionId, record) {
    const filePath = await this.resolveSessionFile(sessionId, 'turns.jsonl');
    return appendJsonl(filePath, record, { mode: 0o600 });
  }

  async readSummaries(sessionId) {
    const filePath = await this.resolveSessionFile(sessionId, 'summaries.jsonl');
    return readJsonl(filePath, { recover: true, verifyChecksums: true });
  }

  async appendSummary(sessionId, record) {
    const filePath = await this.resolveSessionFile(sessionId, 'summaries.jsonl');
    return appendJsonl(filePath, record, { mode: 0o600 });
  }

  /**
   * Analyze append-only turn records into active chronological turns, logged manual state
   * corrections, superseded turn IDs, and deterministic historyRevision.
   *
   * Single-record atomic commit semantics (M5.5.2):
   * - A replacement `turn` carrying `replacesTurnId` supersedes its target immediately once durable.
   * - A `turn_superseded` record with `replacementTurnId` only takes effect if that replacement exists.
   * - A legacy `turn_superseded` record without `replacementTurnId` only takes effect if a later turn
   *   or `regeneratedFromTurnId` replacement exists (preventing loss of the last turn on partial crash).
   * - Diagnostic `regen_intent` records are ignored for active turns and state.
   */
  computeTurnHistory(rawRecords) {
    const validRecords = Array.isArray(rawRecords) ? rawRecords.filter((r) => r && typeof r === 'object') : [];
    const bySeq = (a, b) => (Number.isInteger(a.seq) ? a.seq : 0) - (Number.isInteger(b.seq) ? b.seq : 0);
    const ordered = [...validRecords].sort(bySeq);

    const turnRecords = ordered.filter((r) => (r.recordType === 'turn' || !r.recordType) && typeof r.turnId === 'string');
    const stateCorrections = ordered.filter((r) => r.recordType === 'state_correction');
    const turnIdsPresent = new Set(turnRecords.map((t) => t.turnId));
    const supersededIds = new Set();

    // 1. Replacement turns commit supersession atomically in a single record.
    for (const r of turnRecords) {
      if (typeof r.replacesTurnId === 'string' && turnIdsPresent.has(r.replacesTurnId)) {
        supersededIds.add(r.replacesTurnId);
      }
    }

    // 2. Explicit turn_superseded records (safe for both M5.5 and legacy pre-M5.5 logs).
    for (const r of ordered) {
      if (r.recordType !== 'turn_superseded' || typeof r.supersededTurnId !== 'string') continue;
      if (typeof r.replacementTurnId === 'string') {
        if (turnIdsPresent.has(r.replacementTurnId)) {
          supersededIds.add(r.supersededTurnId);
        }
        continue;
      }
      // Legacy pre-M5.5 fallback: require evidence of a replacement turn.
      const hasLegacyReplacement = turnRecords.some(
        (t) =>
          t.turnId !== r.supersededTurnId &&
          (t.regeneratedFromTurnId === r.supersededTurnId ||
            (Number.isInteger(t.seq) && Number.isInteger(r.seq) && t.seq > r.seq))
      );
      if (hasLegacyReplacement) {
        supersededIds.add(r.supersededTurnId);
      }
    }

    const activeTurns = turnRecords.filter((t) => !supersededIds.has(t.turnId));
    const replayableRecords = [...activeTurns, ...stateCorrections].sort(bySeq);
    const historyRevision = turnRecords.length + stateCorrections.length;
    const activeLastTurnId = activeTurns.length > 0 ? activeTurns[activeTurns.length - 1].turnId : null;

    return {
      turnRecords,
      activeTurns,
      stateCorrections,
      replayableRecords,
      supersededIds,
      historyRevision,
      activeLastTurnId
    };
  }

  /**
   * Collapse append-only turn records into active chronological turns (hiding superseded
   * originals replaced by regenerate, while keeping the raw JSONL audit log intact).
   */
  collapseActiveTurns(rawRecords) {
    return this.computeTurnHistory(rawRecords).activeTurns;
  }

  /**
   * Exclude continuity summaries that are directly invalid, have malformed/cyclic/unknown
   * dependencies, or transitively depend on any invalid summary (M5.5.1).
   * Preserves raw append-only summary history inside summaries.jsonl while ensuring
   * deterministic, fail-closed continuity filtering independent of record order.
   */
  filterValidSummaries(rawSummaries, activeTurns, supersededIds, rawTurns = []) {
    const records = Array.isArray(rawSummaries) ? rawSummaries.filter((r) => r && typeof r === 'object') : [];
    const explicitlyInvalidated = new Set();
    const summaryInvalidations = [];

    for (const r of records) {
      if (r.recordType === 'summary_invalidated') {
        summaryInvalidations.push(r);
        if (Array.isArray(r.invalidatedSummaryIds)) {
          for (const id of r.invalidatedSummaryIds) {
            if (typeof id === 'string') explicitlyInvalidated.add(id);
          }
        }
      }
    }

    const activeTurnIds = new Set(activeTurns.map((t) => t.turnId));
    const supersededTurnSeqs = [];
    for (const t of rawTurns) {
      if (t && supersededIds.has(t.turnId) && Number.isInteger(t.seq)) {
        supersededTurnSeqs.push(t.seq);
      }
    }

    const summaryRecords = records.filter((s) => s.recordType !== 'summary_invalidated' && typeof s.summaryId === 'string');
    const summaryById = new Map();
    for (const s of summaryRecords) {
      summaryById.set(s.summaryId, s);
    }

    const invalidReasonById = new Map();
    const depsById = new Map();

    // Pass 1: direct invalidation + strict dependency syntax validation (fail-closed)
    for (const s of summaryRecords) {
      const id = s.summaryId;
      let directReason = null;

      if (explicitlyInvalidated.has(id)) {
        directReason = 'explicitly_invalidated';
      } else if (Array.isArray(s.provenance?.turnIds) && s.provenance.turnIds.length > 0) {
        const coversMissingOrSuperseded = s.provenance.turnIds.some(
          (tid) => supersededIds.has(tid) || !activeTurnIds.has(tid)
        );
        if (coversMissingOrSuperseded) {
          directReason = 'covers_superseded_turn';
        }
      } else if (Number.isInteger(s.coveredSeqRange?.endSeq) && s.coveredSeqRange.endSeq > 0) {
        const endSeq = s.coveredSeqRange.endSeq;
        if (supersededTurnSeqs.some((seq) => seq <= endSeq)) {
          directReason = 'legacy_range_superseded';
        }
      }

      // Dependency validation: undefined/omitted is treated as [] for legacy M5/M5.5 compatibility.
      const rawDeps = s.provenance?.dependsOnSummaryIds;
      const deps = [];
      if (rawDeps !== undefined) {
        if (!Array.isArray(rawDeps)) {
          directReason = directReason || 'malformed_dependency';
        } else {
          const seen = new Set();
          for (const depId of rawDeps) {
            if (typeof depId !== 'string' || depId.trim().length === 0) {
              directReason = directReason || 'malformed_dependency';
              break;
            }
            if (depId === id) {
              directReason = directReason || 'self_dependency';
              break;
            }
            if (seen.has(depId)) {
              directReason = directReason || 'duplicate_dependency';
              break;
            }
            if (!summaryById.has(depId)) {
              directReason = directReason || 'unknown_dependency';
              break;
            }
            seen.add(depId);
            deps.push(depId);
          }
        }
      }

      depsById.set(id, deps);
      if (directReason) {
        invalidReasonById.set(id, directReason);
      }
    }

    // Pass 2: cycle detection (3-color DFS; any node in or leading to a cycle fails closed)
    const color = new Map(); // 0=unvisited, 1=visiting, 2=done
    const hasCycle = new Map();
    const visit = (id) => {
      const c = color.get(id) || 0;
      if (c === 1) return true;
      if (c === 2) return hasCycle.get(id) === true;
      color.set(id, 1);
      const deps = depsById.get(id) || [];
      let cyclic = false;
      for (const depId of deps) {
        if (visit(depId)) {
          cyclic = true;
        }
      }
      color.set(id, 2);
      hasCycle.set(id, cyclic);
      if (cyclic && !invalidReasonById.has(id)) {
        invalidReasonById.set(id, 'circular_dependency');
      }
      return cyclic;
    };
    for (const s of summaryRecords) {
      visit(s.summaryId);
    }

    // Pass 3: deterministic fixed-point transitive invalidation across arbitrary depth
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of summaryRecords) {
        const id = s.summaryId;
        if (invalidReasonById.has(id)) continue;
        const deps = depsById.get(id) || [];
        if (deps.some((depId) => invalidReasonById.has(depId))) {
          invalidReasonById.set(id, 'dependency_invalidated');
          changed = true;
        }
      }
    }

    const validSummaries = [];
    const invalidatedSummaries = [];
    for (const s of summaryRecords) {
      const reason = invalidReasonById.get(s.summaryId);
      if (reason) {
        invalidatedSummaries.push({ ...s, invalidReason: reason });
      } else {
        validSummaries.push(s);
      }
    }

    return { validSummaries, invalidatedSummaries, summaryInvalidations };
  }

  /**
   * Expand a seed set of summary IDs to include every summary that transitively depends on them.
   * Safe against cycles and missing dependency fields.
   */
  collectTransitiveDependents(summaries, seedIds) {
    const invalidSet = new Set(Array.isArray(seedIds) ? seedIds : [...(seedIds || [])]);
    const records = Array.isArray(summaries) ? summaries : [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of records) {
        if (!s || typeof s.summaryId !== 'string' || invalidSet.has(s.summaryId)) continue;
        const deps = s.provenance?.dependsOnSummaryIds;
        if (Array.isArray(deps) && deps.some((depId) => invalidSet.has(depId))) {
          invalidSet.add(s.summaryId);
          changed = true;
        }
      }
    }
    return records
      .filter((s) => s && typeof s.summaryId === 'string' && invalidSet.has(s.summaryId))
      .map((s) => s.summaryId);
  }

  /**
   * Deterministic recovery reconciling interrupted writes between `turns.jsonl`,
   * `summaries.jsonl`, `state.json`, and `metadata.json` without duplicating turns
   * or replaying superseded effects.
   */
  async loadAndReconcile(sessionId) {
    const baseRes = await this.readBaseline(sessionId);
    if (!baseRes.found) {
      return { found: false, valid: false, error: null };
    }
    if (!baseRes.valid || !baseRes.data) {
      return { found: true, valid: false, error: baseRes.error || 'Corrupt session baseline.' };
    }
    const metaRes = await this.readMetadata(sessionId);
    const stateRes = await this.readState(sessionId);
    if (!metaRes.valid || !stateRes.valid) {
      return { found: true, valid: false, error: metaRes.error || stateRes.error || 'Corrupt session metadata or state.' };
    }

    const turnLog = await this.readTurns(sessionId);
    const summaryLog = await this.readSummaries(sessionId);
    const warnings = [...turnLog.warnings, ...summaryLog.warnings];
    let recovered = turnLog.recovered || summaryLog.recovered;

    let state = stateRes.data;
    let metadata = metaRes.data;

    const history = this.computeTurnHistory(turnLog.records);
    const {
      activeTurns,
      stateCorrections,
      replayableRecords,
      supersededIds,
      historyRevision,
      activeLastTurnId
    } = history;

    const summaryState = this.filterValidSummaries(summaryLog.records, activeTurns, supersededIds, turnLog.records);
    const { validSummaries, invalidatedSummaries } = summaryState;
    const expectedLastSummarizedSeq = validSummaries.reduce(
      (max, s) => Math.max(max, Number.isInteger(s.coveredSeqRange?.endSeq) ? s.coveredSeqRange.endSeq : 0),
      0
    );

    const hasStateLag = turnLog.lastSeq > (state.lastSeq || 0);
    const hasCountMismatch = (state.turnCount || 0) !== activeTurns.length;
    const hasLastTurnMismatch = state.activeLastTurnId !== undefined && state.activeLastTurnId !== activeLastTurnId;
    const hasRevisionMismatch = state.historyRevision !== undefined && state.historyRevision !== historyRevision;
    const hasLegacySuperseded = state.historyRevision === undefined && supersededIds.size > 0;

    const onlyDiagnosticMarkersAhead =
      hasStateLag &&
      !hasCountMismatch &&
      !hasLastTurnMismatch &&
      !hasRevisionMismatch &&
      state.historyRevision !== undefined &&
      turnLog.records
        .filter((r) => r && Number.isInteger(r.seq) && r.seq > (state.lastSeq || 0))
        .every((r) => r.recordType === 'regen_intent' || r.recordType === 'turn_superseded');

    if (onlyDiagnosticMarkersAhead) {
      state = await this.writeState(sessionId, {
        ...state,
        lastSeq: turnLog.lastSeq,
        historyRevision,
        activeLastTurnId
      });
      recovered = true;
      warnings.push(`Reconciled trailing non-turn markers up to seq ${turnLog.lastSeq}.`);
    } else if (hasStateLag || hasCountMismatch || hasLastTurnMismatch || hasRevisionMismatch || hasLegacySuperseded) {
      const priorManualCount = Array.isArray(state.manualCorrections) ? state.manualCorrections.length : 0;
      state = reconstructStateFromHistory(baseRes.data, replayableRecords, {
        lastSeq: turnLog.lastSeq,
        historyRevision,
        activeLastTurnId
      });
      if (priorManualCount > stateCorrections.length) {
        warnings.push('Legacy manual state correction lacked a turns.jsonl delta record and could not be replayed automatically.');
      }
      state = await this.writeState(sessionId, state);
      recovered = true;
      warnings.push(`Reconstructed authoritative state from active history up to seq ${turnLog.lastSeq} (rev ${historyRevision}).`);
    }

    const expectedOpeningGenerated = Boolean(metadata.openingGenerated) || activeTurns.some((t) => t.mode === 'opening');
    const expectedLastTurnAt = activeTurns[activeTurns.length - 1]?.ts || (activeTurns.length === 0 ? null : metadata.lastTurnAt);
    const expectedLastSummaryAt = validSummaries[validSummaries.length - 1]?.ts || null;
    const needsMetaReconcile =
      (metadata.lastSeq || 0) !== turnLog.lastSeq ||
      (metadata.turnCount || 0) !== activeTurns.length ||
      metadata.openingGenerated !== expectedOpeningGenerated ||
      (metadata.lastSummarizedSeq || 0) !== expectedLastSummarizedSeq ||
      (metadata.historyRevision !== undefined && metadata.historyRevision !== historyRevision) ||
      (metadata.activeLastTurnId !== undefined && metadata.activeLastTurnId !== activeLastTurnId);

    if (needsMetaReconcile) {
      metadata = await this.writeMetadata(sessionId, {
        ...metadata,
        lastSeq: turnLog.lastSeq,
        turnCount: activeTurns.length,
        historyRevision,
        activeLastTurnId,
        openingGenerated: expectedOpeningGenerated,
        lastTurnAt: expectedLastTurnAt,
        lastSummarizedSeq: expectedLastSummarizedSeq,
        lastSummaryAt: expectedLastSummaryAt
      });
      recovered = true;
      warnings.push(`Reconciled session metadata to seq ${turnLog.lastSeq} (rev ${historyRevision}).`);
    }

    if (invalidatedSummaries.length > 0 && validSummaries.length === 0) {
      warnings.push('Previous continuity summary was invalidated because a covered turn was superseded.');
    }

    return {
      found: true,
      valid: true,
      baseline: baseRes.data,
      metadata,
      state,
      rawTurns: turnLog.records,
      activeTurns,
      stateCorrections,
      replayableRecords,
      supersededIds,
      historyRevision,
      activeLastTurnId,
      summaries: validSummaries,
      allSummaries: summaryLog.records,
      invalidatedSummaries,
      lastSeq: turnLog.lastSeq,
      recovered,
      warnings
    };
  }

  async listSessions() {
    await ensureDir(this.sessionsDir, 0o700);
    const entries = await fs.readdir(this.sessionsDir, { withFileTypes: true }).catch(() => []);
    const sessions = [];
    const corruptSessions = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionId = entry.name;
      try {
        await assertNoSymlinkEscape(this.sessionsDir, resolveInside(this.sessionsDir, sessionId));
        const baseRes = await this.readBaseline(sessionId);
        const metaRes = await this.readMetadata(sessionId);
        if (!baseRes.valid || !metaRes.valid) {
          corruptSessions.push({ sessionId, error: baseRes.error || metaRes.error || 'Unreadable session files.' });
          continue;
        }
        sessions.push({
          sessionId,
          title: metaRes.data.title,
          status: metaRes.data.status,
          packId: baseRes.data.source.packId,
          packTitle: baseRes.data.source.packTitle,
          characterId: baseRes.data.source.characterId,
          characterDisplayName: baseRes.data.frozenCharacter.displayName,
          language: baseRes.data.config.language,
          turnCount: metaRes.data.turnCount || 0,
          openingGenerated: Boolean(metaRes.data.openingGenerated),
          autoSummarize: Boolean(metaRes.data.autoSummarize),
          lastTurnAt: metaRes.data.lastTurnAt || null,
          createdAt: metaRes.data.createdAt,
          updatedAt: metaRes.data.updatedAt
        });
      } catch (error) {
        corruptSessions.push({ sessionId, error: error?.message || 'Unreadable session directory.' });
      }
    }

    sessions.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    return { sessions, corruptSessions };
  }

  async deleteSession(sessionId) {
    const dir = await this.resolveSessionDir(sessionId);
    const stat = await fs.lstat(dir).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (!stat) return false;
    if (stat.isSymbolicLink()) {
      await fs.unlink(dir);
      return true;
    }
    await fs.rm(dir, { recursive: true, force: true });
    return true;
  }
}
