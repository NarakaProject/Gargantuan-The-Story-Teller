import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../storage/atomic.js';
import {
  assertNoSymlinkEscape,
  assertSafeSegment,
  ensureDir,
  resolveInside
} from '../storage/paths.js';
import { canonicalSha256 } from '../utils/canonical-json.js';

/**
 * M7.0 — Portable, Secret-Free Export & Re-Import Service.
 *
 * Guarantees:
 * - Explicit allowlist packaging (`narratives/`, `characters/`, `sessions/` + optional sanitized preferences).
 * - Vault files (`vault.enc.json`, `vault.enc.bak`), API keys, master secrets, ciphertext, and
 *   credential IDs NEVER enter exports.
 * - Mandatory SHA-256 per-entry and full-package checksums.
 * - Strict path-traversal and symlink protection.
 * - Preview performs zero mutation; import requires explicit `confirm: true` and refuses
 *   silent overwrite unless `replaceExisting: true`.
 * - Write errors trigger best-effort rollback of touched files so existing data stays intact.
 */

export const EXPORT_FORMAT = 'gargantuan-export';
export const EXPORT_SCHEMA_VERSION = '1.0.0';
export const MAX_EXPORT_BYTES = 32 * 1024 * 1024; // 32 MiB decoded ceiling

const FORBIDDEN_PATH_RE = /(?:^|\/)(?:\.\.|vault|credentials|backups)(?:\/|$)|\\|\0/i;
const SAFE_EXPORT_PATH_RE =
  /^(?:narratives\/[a-zA-Z0-9._-]+\.json|narratives\/[a-zA-Z0-9._-]+\.docs\/[a-zA-Z0-9._-]+|characters\/[a-zA-Z0-9._-]+(?:\.integrations|\.drafts)?\.json|sessions\/[a-zA-Z0-9._-]+\/(?:session\.json|metadata\.json|state\.json|turns\.jsonl|summaries\.jsonl))$/;
const FORBIDDEN_PREF_KEYS = new Set([
  'activeCredentialId',
  'credentials',
  'apiKey',
  'api_key',
  'masterSecret',
  'dek',
  'kek',
  'ciphertext',
  'manifestMac',
  'authorization',
  'vault',
  '__proto__',
  'constructor',
  'prototype'
]);
const SECRET_TOKEN_RE = /\b(?:gsk_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-or-v1-[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{24,})\b/;

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sanitizeProviderPreferences(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object') return null;
  const providers = {};
  if (rawCfg.providers && typeof rawCfg.providers === 'object') {
    for (const [pid, pcfg] of Object.entries(rawCfg.providers)) {
      if (!pcfg || typeof pcfg !== 'object') continue;
      providers[pid] = {
        enabled: Boolean(pcfg.enabled),
        modelId: typeof pcfg.modelId === 'string' ? pcfg.modelId : '',
        temperature: typeof pcfg.temperature === 'number' ? pcfg.temperature : 0.7,
        maxOutputTokens: Number.isInteger(pcfg.maxOutputTokens) ? pcfg.maxOutputTokens : 1200,
        selectionMode: pcfg.selectionMode === 'auto' ? 'auto' : 'manual',
        allowLan: Boolean(pcfg.allowLan),
        // Preserve endpoint preference ONLY (never credentials/keys/credentialIds)
        baseUrl: typeof pcfg.baseUrl === 'string' ? pcfg.baseUrl : ''
      };
    }
  }
  return {
    activeProviderId: typeof rawCfg.activeProviderId === 'string' ? rawCfg.activeProviderId : '',
    providers
  };
}

function hasForbiddenPrefKeys(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((v) => hasForbiddenPrefKeys(v, seen));
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_PREF_KEYS.has(k)) return true;
    if (hasForbiddenPrefKeys(value[k], seen)) return true;
  }
  return false;
}

function assertSafeRelativeExportPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.startsWith('/')) {
    throw makeError(400, 'UNSAFE_EXPORT_PATH', `Invalid export path "${String(relPath)}".`);
  }
  if (FORBIDDEN_PATH_RE.test(relPath) || !SAFE_EXPORT_PATH_RE.test(relPath)) {
    throw makeError(400, 'UNSAFE_EXPORT_PATH', `Disallowed or unsafe export path "${relPath}".`);
  }
  return relPath;
}

function classifyPath(relPath) {
  if (relPath.startsWith('narratives/') && relPath.includes('.docs/')) return 'document_sidecar';
  if (relPath.startsWith('narratives/')) return 'narrative_pack';
  if (relPath.startsWith('characters/')) return 'character_data';
  if (relPath.startsWith('sessions/')) return 'session_file';
  return 'unknown';
}

export class ExportService {
  /**
   * @param {{ dataDir: string, narratives: string, characters: string, sessions: string, config: string }} layout
   * @param {{ narrativeStore: any, charactersStore: any, sessionsStore: any, providerConfigStore?: any, settingsPath?: string, maxBytes?: number }} deps
   */
  constructor(layout, deps) {
    this.layout = layout;
    this.narrativeStore = deps.narrativeStore;
    this.charactersStore = deps.charactersStore;
    this.sessionsStore = deps.sessionsStore;
    this.providerConfigStore = deps.providerConfigStore || null;
    this.settingsPath = deps.settingsPath || path.join(layout.config, 'settings.json');
    this.maxBytes = deps.maxBytes ?? MAX_EXPORT_BYTES;
  }

  _rootForRelPath(relPath) {
    const [top, ...rest] = relPath.split('/');
    if (top === 'narratives') return { root: this.layout.narratives, rest };
    if (top === 'characters') return { root: this.layout.characters, rest };
    if (top === 'sessions') return { root: this.layout.sessions, rest };
    throw makeError(400, 'UNSAFE_EXPORT_PATH', `Unsupported export root "${top}".`);
  }

  async _resolveDiskTarget(relPath) {
    assertSafeRelativeExportPath(relPath);
    const { root, rest } = this._rootForRelPath(relPath);
    for (const seg of rest) assertSafeSegment(seg, 'export path segment');
    await ensureDir(root, 0o700);
    const full = resolveInside(root, ...rest);
    return assertNoSymlinkEscape(root, full);
  }

  async _collectFileEntry(relPath, entries) {
    assertSafeRelativeExportPath(relPath);
    const diskPath = await this._resolveDiskTarget(relPath);
    let buf;
    try {
      const stat = await fs.lstat(diskPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      buf = await fs.readFile(diskPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }

    const isBinary = relPath.includes('.docs/');
    const content = isBinary ? buf.toString('base64') : buf.toString('utf8');
    entries.push({
      path: relPath,
      kind: classifyPath(relPath),
      encoding: isBinary ? 'base64' : 'utf8',
      sha256: sha256Hex(buf),
      sizeBytes: buf.byteLength,
      content
    });
    return true;
  }

  async _collectPackEntries(packId, entries, packIds, characterPackIds) {
    const safePackId = assertSafeSegment(packId, 'pack ID');
    const addedPack = await this._collectFileEntry(`narratives/${safePackId}.json`, entries);
    if (addedPack) {
      packIds.add(safePackId);
      const docsDir = resolveInside(this.layout.narratives, `${safePackId}.docs`);
      try {
        const stat = await fs.lstat(docsDir);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          const docFiles = (await fs.readdir(docsDir, { withFileTypes: true })).filter((d) => d.isFile());
          for (const d of docFiles) {
            if (/\.tmp$|\.staging$|\.lock$/i.test(d.name)) continue;
            await this._collectFileEntry(`narratives/${safePackId}.docs/${d.name}`, entries);
          }
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }

    const c1 = await this._collectFileEntry(`characters/${safePackId}.json`, entries);
    const c2 = await this._collectFileEntry(`characters/${safePackId}.integrations.json`, entries);
    const c3 = await this._collectFileEntry(`characters/${safePackId}.drafts.json`, entries);
    if (c1 || c2 || c3) characterPackIds.add(safePackId);
  }

  async _collectSessionEntries(sessionId, entries, sessionIds) {
    const safeSessId = assertSafeSegment(sessionId, 'session ID');
    const files = ['session.json', 'metadata.json', 'state.json', 'turns.jsonl', 'summaries.jsonl'];
    let any = false;
    for (const f of files) {
      const ok = await this._collectFileEntry(`sessions/${safeSessId}/${f}`, entries);
      if (ok) any = true;
    }
    if (any) sessionIds.add(safeSessId);
    return any;
  }

  /**
   * Deduplicate IDs case-insensitively (matching pack-lock.js key semantics) and sort deterministically
   * so nested lock acquisition is always deadlock-free across multi-resource exports and imports.
   */
  _sortUniqueIds(ids) {
    const byKey = new Map();
    for (const raw of ids) {
      if (typeof raw !== 'string' || raw.length === 0) continue;
      const key = raw.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, raw);
    }
    return [...byKey.entries()]
      .sort(([ka, va], [kb, vb]) => ka.localeCompare(kb) || va.localeCompare(vb))
      .map(([, v]) => v);
  }

  _extractAffectedResources(entries) {
    const packIds = new Set();
    const sessionIds = new Set();
    for (const entry of entries) {
      const rel = entry.path;
      if (rel.startsWith('narratives/')) {
        const seg = rel.split('/')[1] || '';
        const pid = seg.endsWith('.docs') ? seg.slice(0, -5) : seg.replace(/\.json$/, '');
        if (pid) packIds.add(pid);
      } else if (rel.startsWith('characters/')) {
        const seg = rel.split('/')[1] || '';
        const pid = seg.replace(/\.(?:integrations|drafts)\.json$|\.json$/, '');
        if (pid) packIds.add(pid);
      } else if (rel.startsWith('sessions/')) {
        const sid = rel.split('/')[1] || '';
        if (sid) sessionIds.add(sid);
      }
    }
    return {
      packIds: this._sortUniqueIds(packIds),
      sessionIds: this._sortUniqueIds(sessionIds)
    };
  }

  /**
   * Acquire all affected pack locks (sorted ascending) then all affected session locks
   * (sorted ascending), keeping them held simultaneously for the duration of `fn`.
   * Reuses the existing non-reentrant FIFO coordinators — callers MUST NOT invoke
   * `withPackLock`/`withSessionLock` for an already-locked ID inside `fn`.
   */
  async _withOrderedLocks(packIds, sessionIds, fn) {
    const orderedPacks = this._sortUniqueIds(packIds);
    const orderedSessions = this._sortUniqueIds(sessionIds);
    const packLockFn = (id, next) => this.narrativeStore.lockCoordinator.withPackLock(id, next);
    const sessLockFn = (id, next) =>
      this.sessionsStore.lockCoordinator?.withPackLock
        ? this.sessionsStore.lockCoordinator.withPackLock(id, next)
        : this.sessionsStore.withSessionLock(id, next);

    const steps = [
      ...orderedPacks.map((id) => (next) => packLockFn(id, next)),
      ...orderedSessions.map((id) => (next) => sessLockFn(id, next))
    ];

    const run = (index) => {
      if (index >= steps.length) return fn();
      return steps[index](() => run(index + 1));
    };
    return run(0);
  }

  async _ensureDirTracked(dirPath, rootPath, createdDirs, createdSet) {
    const normalizedRoot = await fs.realpath(rootPath).catch(() => path.resolve(rootPath));
    const toCreate = [];
    let current = path.resolve(dirPath);
    while (current !== normalizedRoot && current.startsWith(normalizedRoot + path.sep)) {
      if (createdSet.has(current)) break;
      try {
        await fs.lstat(current);
        break;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
        toCreate.push(current);
        current = path.dirname(current);
      }
    }
    await ensureDir(dirPath, 0o700);
    // Record deepest-last so reverse iteration removes child directories before parents.
    for (const dir of toCreate.reverse()) {
      if (!createdSet.has(dir)) {
        createdSet.add(dir);
        createdDirs.push(dir);
      }
    }
  }

  /**
   * Create a portable, secret-free export bundle (`project`, `pack`, or `session`).
   */
  async createExport({ scope = 'project', targetId = null, includePreferences = false } = {}) {
    if (!['project', 'pack', 'session'].includes(scope)) {
      throw makeError(400, 'INVALID_EXPORT_SCOPE', 'scope must be "project", "pack", or "session".');
    }

    const entries = [];
    const packIds = new Set();
    const characterPackIds = new Set();
    const sessionIds = new Set();

    if (scope === 'pack') {
      if (!targetId) throw makeError(400, 'MISSING_TARGET_ID', 'targetId (packId) is required for pack export.');
      const safePackId = assertSafeSegment(targetId, 'pack ID');
      await this.narrativeStore.lockCoordinator.withPackLock(safePackId, async () => {
        await this._collectPackEntries(safePackId, entries, packIds, characterPackIds);
      });
      if (packIds.size === 0) {
        throw makeError(404, 'PACK_NOT_FOUND', `Narrative Pack "${safePackId}" was not found.`);
      }
    } else if (scope === 'session') {
      if (!targetId) throw makeError(400, 'MISSING_TARGET_ID', 'targetId (sessionId) is required for session export.');
      const safeSessId = assertSafeSegment(targetId, 'session ID');
      await this.sessionsStore.withSessionLock(safeSessId, async () => {
        await this._collectSessionEntries(safeSessId, entries, sessionIds);
      });
      if (sessionIds.size === 0) {
        throw makeError(404, 'SESSION_NOT_FOUND', `Session "${safeSessId}" was not found.`);
      }
    } else {
      // Full secret-free narrative project snapshot — hold ALL affected pack and session locks
      // together in deterministic sorted order so the snapshot is internally consistent.
      await ensureDir(this.layout.narratives, 0o700);
      await ensureDir(this.layout.characters, 0o700);
      await ensureDir(this.layout.sessions, 0o700);

      const narEntries = await fs.readdir(this.layout.narratives, { withFileTypes: true }).catch(() => []);
      const narPackIds = narEntries
        .filter((d) => d.isFile() && d.name.endsWith('.json'))
        .map((d) => d.name.slice(0, -5));
      const narDocPackIds = narEntries
        .filter((d) => d.isDirectory() && d.name.endsWith('.docs'))
        .map((d) => d.name.slice(0, -5));
      const charPackIds = (await fs.readdir(this.layout.characters, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isFile() && d.name.endsWith('.json'))
        .map((d) => d.name.replace(/\.(?:integrations|drafts)\.json$|\.json$/, ''));
      const sessDirIds = (await fs.readdir(this.layout.sessions, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);

      const allPackIds = this._sortUniqueIds([...narPackIds, ...narDocPackIds, ...charPackIds]);
      const allSessionIds = this._sortUniqueIds(sessDirIds);

      await this._withOrderedLocks(allPackIds, allSessionIds, async () => {
        for (const pid of allPackIds) {
          await this._collectPackEntries(pid, entries, packIds, characterPackIds);
        }
        for (const sid of allSessionIds) {
          await this._collectSessionEntries(sid, entries, sessionIds);
        }
      });
    }

    let preferences = null;
    if (includePreferences) {
      let settings = null;
      try {
        const raw = JSON.parse(await fs.readFile(this.settingsPath, 'utf8'));
        settings = {
          uiLanguage: raw?.uiLanguage === 'id' ? 'id' : 'en',
          theme: ['system', 'light', 'dark'].includes(raw?.theme) ? raw.theme : 'system'
        };
      } catch {
        settings = null;
      }
      const providerPreferences = this.providerConfigStore
        ? sanitizeProviderPreferences(this.providerConfigStore.getSnapshot())
        : null;
      preferences = { settings, providerPreferences };
      if (hasForbiddenPrefKeys(preferences) || SECRET_TOKEN_RE.test(JSON.stringify(preferences))) {
        throw makeError(500, 'SECRET_LEAK_BLOCKED', 'Refused export containing disallowed credential fields.');
      }
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    const totalBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
    if (totalBytes > this.maxBytes) {
      throw makeError(413, 'EXPORT_TOO_LARGE', `Export size (${totalBytes} bytes) exceeds limit of ${this.maxBytes} bytes.`);
    }

    const body = {
      format: EXPORT_FORMAT,
      schemaVersion: EXPORT_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      scope,
      targetId: targetId || null,
      appVersion: '0.7.0',
      secretFree: true,
      entries,
      preferences,
      manifest: {
        packIds: [...packIds].sort(),
        characterPackIds: [...characterPackIds].sort(),
        sessionIds: [...sessionIds].sort(),
        entryCount: entries.length,
        totalBytes
      }
    };

    return {
      ...body,
      packageSha256: canonicalSha256(body)
    };
  }

  /**
   * Validate an untrusted export bundle completely (schema, version, checksums,
   * safe paths, secret-free preferences, and conflicts) without writing to disk.
   */
  async validateAndPreview(bundle) {
    const errors = [];
    const warnings = [];
    const willCreate = [];
    const conflicts = [];
    const decodedEntries = [];

    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      return { valid: false, compatible: false, errors: ['Export package must be a JSON object.'], warnings, willCreate, conflicts, manifest: null };
    }
    if (bundle.format !== EXPORT_FORMAT) {
      errors.push(`Unsupported format "${String(bundle.format)}". Expected "${EXPORT_FORMAT}".`);
    }
    if (bundle.schemaVersion !== EXPORT_SCHEMA_VERSION) {
      errors.push(`Unsupported schemaVersion "${String(bundle.schemaVersion)}". Expected "${EXPORT_SCHEMA_VERSION}".`);
    }
    if (typeof bundle.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(bundle.packageSha256)) {
      errors.push('Missing or malformed packageSha256 checksum.');
    } else {
      const { packageSha256, ...withoutHash } = bundle;
      const computed = canonicalSha256(withoutHash);
      if (computed !== packageSha256) {
        errors.push('Package integrity checksum mismatch (packageSha256).');
      }
    }

    if (bundle.preferences !== null && bundle.preferences !== undefined) {
      if (hasForbiddenPrefKeys(bundle.preferences) || SECRET_TOKEN_RE.test(JSON.stringify(bundle.preferences))) {
        errors.push('Export preferences contained disallowed credential or secret fields.');
      } else {
        warnings.push('Preferences are previewed only; API keys and vault secrets are never imported.');
      }
    }

    const rawEntries = Array.isArray(bundle.entries) ? bundle.entries : null;
    if (!rawEntries || rawEntries.length === 0) {
      errors.push('Export package contains no entries.');
    } else {
      let totalBytes = 0;
      const seenPaths = new Set();

      for (const entry of rawEntries) {
        if (!entry || typeof entry !== 'object') {
          errors.push('Invalid non-object entry in export package.');
          continue;
        }
        try {
          assertSafeRelativeExportPath(entry.path);
        } catch (err) {
          errors.push(err.message);
          continue;
        }
        if (seenPaths.has(entry.path)) {
          errors.push(`Duplicate entry path "${entry.path}".`);
          continue;
        }
        seenPaths.add(entry.path);

        if (entry.encoding !== 'utf8' && entry.encoding !== 'base64') {
          errors.push(`Unsupported encoding "${String(entry.encoding)}" for "${entry.path}".`);
          continue;
        }
        if (typeof entry.content !== 'string') {
          errors.push(`Entry "${entry.path}" is missing string content.`);
          continue;
        }

        const buf = Buffer.from(entry.content, entry.encoding);
        totalBytes += buf.byteLength;
        if (totalBytes > this.maxBytes) {
          errors.push(`Export package exceeds maximum allowed size of ${this.maxBytes} bytes.`);
          break;
        }
        if (entry.sizeBytes !== buf.byteLength) {
          errors.push(`Size mismatch on entry "${entry.path}".`);
          continue;
        }
        const computedSha = sha256Hex(buf);
        if (entry.sha256 !== computedSha) {
          errors.push(`Checksum mismatch on entry "${entry.path}".`);
          continue;
        }

        // Parse-check structured JSON entries before claiming valid
        if (entry.path.endsWith('.json') && entry.encoding === 'utf8') {
          try {
            const parsed = JSON.parse(buf.toString('utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              errors.push(`Entry "${entry.path}" must contain a JSON object.`);
              continue;
            }
          } catch {
            errors.push(`Entry "${entry.path}" contains malformed JSON.`);
            continue;
          }
        }

        const diskPath = await this._resolveDiskTarget(entry.path);
        let exists = false;
        try {
          await fs.lstat(diskPath);
          exists = true;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
        if (exists) conflicts.push(entry.path);
        else willCreate.push(entry.path);

        decodedEntries.push({ path: entry.path, diskPath, buffer: buf, exists });
      }
    }

    const valid = errors.length === 0;
    return {
      valid,
      compatible: bundle.format === EXPORT_FORMAT && bundle.schemaVersion === EXPORT_SCHEMA_VERSION,
      scope: bundle.scope || 'unknown',
      createdAt: bundle.createdAt || null,
      secretFree: bundle.secretFree !== false,
      manifest: bundle.manifest || null,
      willCreate,
      conflicts,
      warnings,
      errors,
      _decodedEntries: decodedEntries
    };
  }

  /**
   * Public preview endpoint payload (strips raw decoded buffers).
   */
  async previewImport(bundle) {
    const res = await this.validateAndPreview(bundle);
    const { _decodedEntries, ...publicPreview } = res;
    void _decodedEntries;
    return publicPreview;
  }

  /**
   * Commit a validated import bundle under deterministic ordered locks covering every
   * affected Narrative Pack and Session. Re-checks conflicts inside the held locks,
   * reconciles every imported session without recursive locking, and rolls back all
   * file and directory mutations if any write or reconciliation fails.
   * Refuses silent overwrite unless `replaceExisting: true`.
   */
  async applyImport(bundle, { confirm = false, replaceExisting = false } = {}) {
    if (!confirm) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm: true) is required to import.');
    }

    const validated = await this.validateAndPreview(bundle);
    if (!validated.valid) {
      throw makeError(422, 'INVALID_EXPORT_PACKAGE', validated.errors[0] || 'Export package failed validation.', {
        errors: validated.errors
      });
    }

    const { packIds, sessionIds } = this._extractAffectedResources(validated._decodedEntries);

    return this._withOrderedLocks(packIds, sessionIds, async () => {
      // Re-check disk existence inside the held locks so concurrent mutations cannot cause
      // silent overwrites or stale conflict counts.
      const liveWillCreate = [];
      const liveConflicts = [];
      const liveEntries = [];

      for (const item of validated._decodedEntries) {
        let exists = false;
        try {
          const stat = await fs.lstat(item.diskPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            throw makeError(400, 'UNSAFE_EXPORT_PATH', `Refusing to overwrite non-regular file "${item.path}".`);
          }
          exists = true;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
        if (exists) liveConflicts.push(item.path);
        else liveWillCreate.push(item.path);
        liveEntries.push({ ...item, exists });
      }

      if (liveConflicts.length > 0 && !replaceExisting) {
        throw makeError(409, 'IMPORT_CONFLICT', 'Import conflicts with existing local data. Confirm replaceExisting to overwrite.', {
          conflicts: liveConflicts
        });
      }

      const rollbackItems = [];
      const createdDirs = [];
      const createdDirSet = new Set();
      const reconciledSessions = [];

      try {
        for (const item of liveEntries) {
          let prevBuffer = null;
          if (item.exists) {
            prevBuffer = await fs.readFile(item.diskPath);
          }
          const { root } = this._rootForRelPath(item.path);
          await this._ensureDirTracked(path.dirname(item.diskPath), root, createdDirs, createdDirSet);
          await writeFileAtomic(item.diskPath, item.buffer, { mode: 0o600, strictDirSync: true });
          rollbackItems.push({ diskPath: item.diskPath, prevBuffer });
        }

        // Reconcile every imported session directly inside its ALREADY-HELD lock.
        // Calling `withSessionLock(sid)` here would deadlock the non-reentrant FIFO lock.
        for (const sid of sessionIds) {
          const rec = await this.sessionsStore.loadAndReconcile(sid);
          if (!rec || !rec.found || !rec.valid) {
            throw makeError(
              422,
              'IMPORTED_SESSION_INVALID',
              rec?.error || `Imported session "${sid}" failed integrity validation.`,
              { sessionId: sid }
            );
          }
          reconciledSessions.push({
            sessionId: sid,
            valid: rec.valid,
            recovered: rec.recovered,
            warnings: rec.warnings || []
          });
        }
      } catch (err) {
        // Restore every overwritten file byte-for-byte, unlink newly created files,
        // and remove newly created empty directories.
        for (const rb of rollbackItems.reverse()) {
          if (rb.prevBuffer !== null) {
            await writeFileAtomic(rb.diskPath, rb.prevBuffer, { mode: 0o600, strictDirSync: true }).catch(() => {});
          } else {
            await fs.unlink(rb.diskPath).catch(() => {});
          }
        }
        for (const dir of createdDirs.reverse()) {
          await fs.rmdir(dir).catch(() => {});
        }
        throw err;
      }

      return {
        importedCount: liveEntries.length,
        createdCount: liveWillCreate.length,
        replacedCount: liveConflicts.length,
        sessions: reconciledSessions,
        warnings: validated.warnings
      };
    });
  }
}
