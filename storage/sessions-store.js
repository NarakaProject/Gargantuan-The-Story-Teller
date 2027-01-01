import fs from 'node:fs/promises';
import { validateAndApplyStateDelta } from '../sessions/schema.js';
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
   * Collapse append-only turn records into active chronological turns (hiding superseded
   * originals replaced by regenerate, while keeping the raw JSONL audit log intact).
   */
  collapseActiveTurns(rawRecords) {
    const supersededIds = new Set();
    for (const r of rawRecords) {
      if (r && r.recordType === 'turn_superseded' && typeof r.supersededTurnId === 'string') {
        supersededIds.add(r.supersededTurnId);
      }
    }
    return rawRecords.filter((r) => r && r.recordType !== 'turn_superseded' && !supersededIds.has(r.turnId));
  }

  /**
   * Deterministic recovery reconciling interrupted writes between `turns.jsonl`
   * and `state.json` / `metadata.json` without duplicating turns.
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
    const activeTurns = this.collapseActiveTurns(turnLog.records);

    // If turns.jsonl advanced past state.json due to interrupted write after JSONL append,
    // replay pending appliedStateDelta records deterministically.
    const behindSeq = turnLog.lastSeq > (state.lastSeq || 0);
    if (behindSeq) {
      const pending = turnLog.records
        .filter((r) => r && r.recordType !== 'turn_superseded' && Number.isInteger(r.seq) && r.seq > (state.lastSeq || 0))
        .sort((a, b) => a.seq - b.seq);
      for (const turn of pending) {
        if (turn.appliedStateDelta && typeof turn.appliedStateDelta === 'object') {
          const applied = validateAndApplyStateDelta(state, turn.appliedStateDelta, { seq: turn.seq, source: 'turn_delta' });
          state = applied.nextState;
        }
        state.lastSeq = turn.seq;
      }
      state.turnCount = activeTurns.length;
      state = await this.writeState(sessionId, state);

      metadata.lastSeq = turnLog.lastSeq;
      metadata.turnCount = activeTurns.length;
      metadata.openingGenerated = metadata.openingGenerated || activeTurns.some((t) => t.mode === 'opening');
      metadata.lastTurnAt = activeTurns[activeTurns.length - 1]?.ts || metadata.lastTurnAt;
      metadata = await this.writeMetadata(sessionId, metadata);

      recovered = true;
      warnings.push(`Recovered session state from turns.jsonl up to seq ${turnLog.lastSeq}.`);
    }

    return {
      found: true,
      valid: true,
      baseline: baseRes.data,
      metadata,
      state,
      rawTurns: turnLog.records,
      activeTurns,
      summaries: summaryLog.records,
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
