import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, syncDirectory, writeJsonAtomic } from './atomic.js';
import { createPackLockCoordinator } from './pack-lock.js';
import {
  PathSecurityError,
  assertNoSymlinkEscape,
  assertSafeSegment,
  ensureDir,
  resolveInside
} from './paths.js';
import { validateStoredPack } from '../narratives/schema.js';

export const COMMIT_OUTCOMES = Object.freeze({
  DEFINITELY_NOT_COMMITTED: 'definitely_not_committed',
  COMMITTED_AND_DURABLE: 'committed_and_durable',
  COMMITTED_DURABILITY_UNCERTAIN: 'committed_durability_uncertain',
  RECOVERY_REQUIRED: 'recovery_required'
});

const DEFAULT_RETIREMENT_GRACE_MS = 300_000;

const DEFAULT_STATE = {
  schemaVersion: '1.0.0',
  activePackId: null,
  sampleSeeded: false,
  updatedAt: null
};

const OPEN_READ_FLAGS =
  fs.constants?.O_NOFOLLOW !== undefined
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

const OPEN_STAGING_FLAGS =
  fs.constants?.O_NOFOLLOW !== undefined
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;

export class NarrativeStore {
  constructor(layout, options = {}) {
    this.narrativesDir = layout.narratives;
    this.statePath = resolveInside(layout.config, 'narrative-state.json');
    this.retirementGraceMs = options.retirementGraceMs ?? DEFAULT_RETIREMENT_GRACE_MS;
    this.now = options.now || (() => Date.now());
    this.logger = options.logger || null;
    this.fsHooks = options.fsHooks || {};
    this.onPackDeleted = options.onPackDeleted || null;
    this.lockCoordinator = options.lockCoordinator || createPackLockCoordinator();

    this.sidecarLeases = new Map();
    this.shuttingDown = false;
    this.readerWaiters = [];
  }

  leaseKey(packId, filename) {
    return `${packId}/${filename}`;
  }

  getOrCreateLease(key) {
    let entry = this.sidecarLeases.get(key);
    if (!entry) {
      entry = { readers: 0, writer: false, retiredAt: null, deletePending: false };
      this.sidecarLeases.set(key, entry);
    }
    return entry;
  }

  getLeaseSnapshot(packId, filename) {
    const entry = this.sidecarLeases.get(this.leaseKey(packId, filename));
    return entry ? { ...entry } : { readers: 0, writer: false, retiredAt: null, deletePending: false };
  }

  getTotalActiveReaders() {
    let total = 0;
    for (const entry of this.sidecarLeases.values()) {
      total += entry.readers;
    }
    return total;
  }

  notifyReaderWaiters() {
    if (this.getTotalActiveReaders() === 0 && this.readerWaiters.length > 0) {
      const waiters = this.readerWaiters.splice(0);
      for (const resolve of waiters) resolve(true);
    }
  }

  beginShutdown() {
    this.shuttingDown = true;
  }

  waitForActiveReaders(timeoutMs = 5000) {
    if (this.getTotalActiveReaders() === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve(this.getTotalActiveReaders() === 0);
      }, timeoutMs);
      timer.unref?.();
      this.readerWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  withPackLock(packId, fn) {
    return this.lockCoordinator.withPackLock(packId, fn);
  }

  async verifySafeDirectory(dirPath, createIfMissing = false) {
    await assertNoSymlinkEscape(this.narrativesDir, dirPath);
    if (createIfMissing) {
      await ensureDir(dirPath, 0o700);
    }
    const stat = await fs.lstat(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new PathSecurityError('Storage path must be a real directory, not a symlink.');
    }
    await assertNoSymlinkEscape(this.narrativesDir, dirPath);
    if (process.platform !== 'win32') {
      await fs.chmod(dirPath, 0o700).catch(() => {});
    }
  }

  async resolvePackPath(packId) {
    const safeId = assertSafeSegment(String(packId || '').toLowerCase(), 'pack ID');
    const candidate = resolveInside(this.narrativesDir, `${safeId}.json`);
    return assertNoSymlinkEscape(this.narrativesDir, candidate);
  }

  async resolveDocsDir(packId) {
    const safeId = assertSafeSegment(String(packId || '').toLowerCase(), 'pack ID');
    const candidate = resolveInside(this.narrativesDir, `${safeId}.docs`);
    return assertNoSymlinkEscape(this.narrativesDir, candidate);
  }

  async resolveSidecarPath(packId, filename) {
    const safeName = assertSafeSegment(filename, 'sidecar filename');
    const docsDir = await this.resolveDocsDir(packId);
    const candidate = resolveInside(docsDir, safeName);
    return assertNoSymlinkEscape(this.narrativesDir, candidate);
  }

  async readState() {
    try {
      const state = await readJson(this.statePath, null);
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        return { ...DEFAULT_STATE };
      }
      return {
        schemaVersion: '1.0.0',
        activePackId: typeof state.activePackId === 'string' && state.activePackId ? state.activePackId : null,
        sampleSeeded: state.sampleSeeded === true,
        updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : null
      };
    } catch {
      return { ...DEFAULT_STATE };
    }
  }

  async writeState(patch) {
    const current = await this.readState();
    const next = {
      schemaVersion: '1.0.0',
      activePackId: patch.activePackId !== undefined ? patch.activePackId : current.activePackId,
      sampleSeeded: patch.sampleSeeded !== undefined ? Boolean(patch.sampleSeeded) : current.sampleSeeded,
      updatedAt: new Date(this.now()).toISOString()
    };
    await writeJsonAtomic(this.statePath, next, { mode: 0o600 });
    return next;
  }

  async exists(packId) {
    const filePath = await this.resolvePackPath(packId);
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async savePack(pack, options = {}) {
    const filePath = await this.resolvePackPath(pack.id);
    await writeJsonAtomic(filePath, pack, {
      mode: 0o600,
      strictDirSync: options.strictDirSync ?? false,
      afterRenameHook: options.afterRenameHook || this.fsHooks.afterMetadataRename
    });
    return pack;
  }

  async getPack(packId) {
    const filePath = await this.resolvePackPath(packId);
    let raw;
    try {
      const handle = await fs.open(filePath, OPEN_READ_FLAGS);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          return { found: true, valid: false, pack: null, error: `Pack "${packId}" is not a regular file.` };
        }
        raw = JSON.parse(await handle.readFile('utf8'));
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { found: false, valid: false, pack: null, error: null };
      }
      if (error && error.code === 'ELOOP') {
        throw new PathSecurityError(`Rejected symlinked pack file "${packId}".`);
      }
      return {
        found: true,
        valid: false,
        pack: null,
        error: `Failed to parse stored pack "${packId}": invalid JSON.`
      };
    }

    const validation = validateStoredPack(raw);
    if (!validation.valid) {
      return {
        found: true,
        valid: false,
        pack: null,
        error: `Stored pack "${packId}" failed schema validation: ${validation.errors.map((e) => e.message).join(' ')}`
      };
    }
    return { found: true, valid: true, pack: validation.pack, error: null };
  }

  async listPacks() {
    let entries = [];
    try {
      entries = await fs.readdir(this.narrativesDir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return { packs: [], corruptPacks: [] };
      throw error;
    }

    const packs = [];
    const corruptPacks = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const packId = path.basename(entry.name, '.json');
      try {
        const res = await this.getPack(packId);
        if (res.found && res.valid) {
          packs.push(res.pack);
        } else if (res.found && !res.valid) {
          corruptPacks.push({
            filename: entry.name,
            id: packId,
            reason: res.error || 'Failed validation.'
          });
        }
      } catch (error) {
        corruptPacks.push({
          filename: entry.name,
          id: packId,
          reason: error instanceof SyntaxError ? 'Invalid JSON file.' : error.message || 'Failed to read pack file.'
        });
      }
    }

    packs.sort((a, b) => a.metadata.title.localeCompare(b.metadata.title));
    return { packs, corruptPacks };
  }

  async readVerifiedSidecarBytes(packId, filename, expectedSha256) {
    const docsDir = await this.resolveDocsDir(packId);
    await this.verifySafeDirectory(docsDir, false);
    const sidecarPath = await this.resolveSidecarPath(packId, filename);

    let handle;
    try {
      handle = await fs.open(sidecarPath, OPEN_READ_FLAGS);
      const stat = await handle.stat();
      if (!stat.isFile()) {
        const err = new Error('Sidecar target is not a regular file.');
        err.statusCode = 422;
        err.code = 'INVALID_SIDECAR_TYPE';
        throw err;
      }
      if (typeof this.fsHooks.beforeReadContent === 'function') {
        await this.fsHooks.beforeReadContent(sidecarPath);
      }
      const buffer = await handle.readFile();
      const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
      if (actualHash !== expectedSha256) {
        const err = new Error('Sidecar SHA-256 hash does not match metadata.');
        err.statusCode = 422;
        err.code = 'SIDECAR_HASH_MISMATCH';
        throw err;
      }
      return buffer;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const err = new Error(`Sidecar file "${filename}" is missing.`);
        err.statusCode = 422;
        err.code = 'SIDECAR_MISSING';
        throw err;
      }
      if (error && error.code === 'ELOOP') {
        throw new PathSecurityError(`Rejected symlinked sidecar "${filename}".`);
      }
      throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async withDocumentReadLease(packId, docId, consumer) {
    let leasedKey = null;
    let leaseReleased = false;
    const release = () => {
      if (!leasedKey || leaseReleased) return;
      leaseReleased = true;
      const entry = this.sidecarLeases.get(leasedKey);
      if (entry && entry.readers > 0) {
        entry.readers -= 1;
        if (entry.readers === 0 && !entry.writer && !entry.deletePending) {
          this.sidecarLeases.delete(leasedKey);
        }
      }
      this.notifyReaderWaiters();
    };

    try {
      const snapshot = await this.withPackLock(packId, async () => {
        const packRes = await this.getPack(packId);
        if (!packRes.found) {
          const err = new Error(`Narrative pack "${packId}" was not found.`);
          err.statusCode = 404;
          err.code = 'PACK_NOT_FOUND';
          throw err;
        }
        if (!packRes.valid || !packRes.pack) {
          const err = new Error(packRes.error || `Narrative pack "${packId}" is unreadable.`);
          err.statusCode = 422;
          err.code = 'CORRUPT_PACK';
          throw err;
        }
        const doc = (packRes.pack.documents || []).find((d) => d.id === docId);
        if (!doc) {
          const err = new Error(`Document "${docId}" was not found in pack "${packId}".`);
          err.statusCode = 404;
          err.code = 'DOCUMENT_NOT_FOUND';
          throw err;
        }
        const key = this.leaseKey(packId, doc.rawStorage.filename);
        const lease = this.getOrCreateLease(key);
        lease.readers += 1;
        leasedKey = key;
        return { pack: packRes.pack, doc };
      });

      if (typeof this.fsHooks.afterAcquireReadLease === 'function') {
        await this.fsHooks.afterAcquireReadLease({ packId, docId, filename: snapshot.doc.rawStorage.filename });
      }

      const rawBuffer = await this.readVerifiedSidecarBytes(
        packId,
        snapshot.doc.rawStorage.filename,
        snapshot.doc.rawStorage.sha256
      );

      if (typeof consumer === 'function') {
        return await consumer({ pack: snapshot.pack, doc: snapshot.doc, rawBuffer });
      }
      return { pack: snapshot.pack, doc: snapshot.doc, rawBuffer };
    } finally {
      release();
    }
  }

  async computeNextRevision(packId, docId, existingDoc) {
    let maxRev = existingDoc?.rawStorage?.revision || 0;
    try {
      const docsDir = await this.resolveDocsDir(packId);
      const entries = await fs.readdir(docsDir);
      const prefix = `${docId}-r`;
      for (const name of entries) {
        if (!name.startsWith(prefix)) continue;
        const match = /-r(\d+)-[a-f0-9]{8}\.raw\.txt$/.exec(name);
        if (match) {
          const n = Number.parseInt(match[1], 10);
          if (n > maxRev) maxRev = n;
        }
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    return maxRev + 1;
  }

  async safeUnlinkRegularFile(targetPath, rootDir) {
    await assertNoSymlinkEscape(rootDir, targetPath);
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      await fs.unlink(targetPath);
      this.logger?.warn('Removed unexpected symlink inside narrative storage', { target: path.basename(targetPath) });
      return { unlinked: true, wasSymlink: true };
    }
    if (!stat.isFile()) {
      return { unlinked: false, reason: 'not_regular_file' };
    }
    await fs.unlink(targetPath);
    return { unlinked: true, wasSymlink: false };
  }

  async classifyPostRenameOutcome(packId, docId, sidecarFilename) {
    try {
      const packRes = await this.getPack(packId);
      if (!packRes.found) {
        return COMMIT_OUTCOMES.DEFINITELY_NOT_COMMITTED;
      }
      if (!packRes.valid || !packRes.pack) {
        return COMMIT_OUTCOMES.RECOVERY_REQUIRED;
      }
      const doc = (packRes.pack.documents || []).find((d) => d.id === docId);
      if (doc && doc.rawStorage?.filename === sidecarFilename) {
        return COMMIT_OUTCOMES.COMMITTED_DURABILITY_UNCERTAIN;
      }
      return COMMIT_OUTCOMES.DEFINITELY_NOT_COMMITTED;
    } catch {
      return COMMIT_OUTCOMES.RECOVERY_REQUIRED;
    }
  }

  async commitDocumentWithSidecar(params) {
    const { packId, docId, rawBuffer, sha256, nextRevision, buildNextPack, supersededFilename = null } = params;
    await this.verifySafeDirectory(this.narrativesDir, true);
    const docsDir = await this.resolveDocsDir(packId);
    await this.verifySafeDirectory(docsDir, true);

    const hash8 = sha256.slice(0, 8);
    const sidecarFilename = `${docId}-r${nextRevision}-${hash8}.raw.txt`;
    const targetPath = await this.resolveSidecarPath(packId, sidecarFilename);
    const stagingName = `.staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}.raw.tmp`;
    const stagingPath = resolveInside(docsDir, stagingName);

    const newKey = this.leaseKey(packId, sidecarFilename);
    const newLease = this.getOrCreateLease(newKey);
    newLease.writer = true;

    let stagingCreated = false;
    let promoted = false;
    let metadataAttempted = false;
    let handle;

    try {
      handle = await fs.open(stagingPath, OPEN_STAGING_FLAGS, 0o600);
      stagingCreated = true;
      await handle.writeFile(rawBuffer);
      await handle.sync();
      await handle.close();
      handle = undefined;

      if (process.platform !== 'win32') {
        await fs.chmod(stagingPath, 0o600).catch(() => {});
      }

      try {
        if (typeof this.fsHooks.beforeLink === 'function') {
          await this.fsHooks.beforeLink(targetPath);
        }
        await fs.link(stagingPath, targetPath);
        promoted = true;
      } catch (linkErr) {
        if (linkErr && linkErr.code === 'EEXIST') {
          const err = new Error(`Sidecar revision "${sidecarFilename}" already exists.`);
          err.statusCode = 409;
          err.code = 'REVISION_COLLISION';
          throw err;
        }
        throw linkErr;
      }

      await fs.unlink(stagingPath).catch(() => {});
      stagingCreated = false;
      await syncDirectory(docsDir, true);

      const rawStorage = {
        filename: sidecarFilename,
        byteLength: rawBuffer.byteLength,
        sha256,
        revision: nextRevision
      };
      const nextPack = buildNextPack(rawStorage);
      metadataAttempted = true;
      await this.savePack(nextPack, { strictDirSync: true });

      if (supersededFilename && supersededFilename !== sidecarFilename) {
        const oldKey = this.leaseKey(packId, supersededFilename);
        const oldLease = this.getOrCreateLease(oldKey);
        oldLease.deletePending = true;
        oldLease.retiredAt = oldLease.retiredAt ?? this.now();
      }

      return {
        pack: nextPack,
        rawStorage,
        commitOutcome: COMMIT_OUTCOMES.COMMITTED_AND_DURABLE
      };
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      if (stagingCreated) {
        await fs.unlink(stagingPath).catch(() => {});
      }

      if (!promoted) {
        error.commitOutcome = COMMIT_OUTCOMES.DEFINITELY_NOT_COMMITTED;
        throw error;
      }

      if (!metadataAttempted || error.phase === 'before_rename') {
        const check = await this.classifyPostRenameOutcome(packId, docId, sidecarFilename);
        if (check === COMMIT_OUTCOMES.DEFINITELY_NOT_COMMITTED) {
          await this.safeUnlinkRegularFile(targetPath, this.narrativesDir).catch(() => {});
        }
        error.commitOutcome = check;
        throw error;
      }

      const outcome = await this.classifyPostRenameOutcome(packId, docId, sidecarFilename);
      if (outcome === COMMIT_OUTCOMES.COMMITTED_DURABILITY_UNCERTAIN) {
        const packRes = await this.getPack(packId);
        if (supersededFilename && supersededFilename !== sidecarFilename) {
          const oldKey = this.leaseKey(packId, supersededFilename);
          const oldLease = this.getOrCreateLease(oldKey);
          oldLease.deletePending = true;
          oldLease.retiredAt = oldLease.retiredAt ?? this.now();
        }
        this.logger?.warn('Metadata commit succeeded but directory fsync failed; sidecars preserved.', {
          packId,
          docId,
          sidecarFilename
        });
        return {
          pack: packRes.pack,
          rawStorage: {
            filename: sidecarFilename,
            byteLength: rawBuffer.byteLength,
            sha256,
            revision: nextRevision
          },
          commitOutcome: COMMIT_OUTCOMES.COMMITTED_DURABILITY_UNCERTAIN
        };
      }

      if (outcome === COMMIT_OUTCOMES.DEFINITELY_NOT_COMMITTED) {
        await this.safeUnlinkRegularFile(targetPath, this.narrativesDir).catch(() => {});
      }
      error.commitOutcome = outcome;
      throw error;
    } finally {
      newLease.writer = false;
      if (newLease.readers === 0 && !newLease.deletePending) {
        this.sidecarLeases.delete(newKey);
      }
    }
  }

  markSidecarRetired(packId, filename) {
    const key = this.leaseKey(packId, filename);
    const lease = this.getOrCreateLease(key);
    lease.deletePending = true;
    lease.retiredAt = lease.retiredAt ?? this.now();
  }

  async runGcForPack(packId) {
    if (this.shuttingDown) return { skipped: true, removed: [] };

    return this.withPackLock(packId, async () => {
      if (this.shuttingDown) return { skipped: true, removed: [] };
      const docsDir = await this.resolveDocsDir(packId);
      let entries;
      try {
        await this.verifySafeDirectory(docsDir, false);
        entries = await fs.readdir(docsDir);
      } catch (error) {
        if (error && error.code === 'ENOENT') return { skipped: false, removed: [] };
        throw error;
      }

      const packRes = await this.getPack(packId);
      if (packRes.found && !packRes.valid) {
        return { skipped: true, reason: 'corrupt_metadata', removed: [] };
      }

      const referenced = new Set(
        packRes.valid && packRes.pack
          ? (packRes.pack.documents || []).map((d) => d.rawStorage?.filename).filter(Boolean)
          : []
      );

      const removed = [];
      const nowTs = this.now();

      for (const name of entries) {
        if (referenced.has(name)) continue;
        const key = this.leaseKey(packId, name);
        const lease = this.sidecarLeases.get(key);
        if (lease && (lease.readers > 0 || lease.writer)) continue;
        if (!lease || !lease.deletePending || lease.retiredAt === null) continue;
        if (nowTs - lease.retiredAt < this.retirementGraceMs) continue;

        const targetPath = resolveInside(docsDir, name);
        const res = await this.safeUnlinkRegularFile(targetPath, this.narrativesDir).catch(() => ({ unlinked: false }));
        if (res.unlinked) {
          removed.push(name);
          this.sidecarLeases.delete(key);
        }
      }

      if (!packRes.found) {
        const remaining = await fs.readdir(docsDir).catch(() => ['nonempty']);
        if (remaining.length === 0) {
          await fs.rmdir(docsDir).catch(() => {});
        }
      }

      return { skipped: false, removed };
    });
  }

  async reconcileSidecars() {
    const report = {
      stagingRemoved: 0,
      orphansRemoved: 0,
      orphanDirsRemoved: 0,
      symlinksRemoved: 0,
      corruptPacksPreserved: [],
      missingSidecars: []
    };

    let entries = [];
    try {
      await this.verifySafeDirectory(this.narrativesDir, true);
      entries = await fs.readdir(this.narrativesDir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return report;
      throw error;
    }

    for (const entry of entries) {
      if (!entry.name.endsWith('.docs')) continue;
      const docsDir = resolveInside(this.narrativesDir, entry.name);
      const packId = entry.name.slice(0, -'.docs'.length);

      let dirStat;
      try {
        dirStat = await fs.lstat(docsDir);
      } catch {
        continue;
      }
      if (dirStat.isSymbolicLink()) {
        await fs.unlink(docsDir).catch(() => {});
        report.symlinksRemoved += 1;
        this.logger?.warn('Removed symlinked .docs directory during startup reconciliation', { name: entry.name });
        continue;
      }
      if (!dirStat.isDirectory()) continue;

      const packRes = await this.getPack(packId);
      const files = await fs.readdir(docsDir);

      if (packRes.found && !packRes.valid) {
        report.corruptPacksPreserved.push(packId);
        continue;
      }

      const referenced = new Set(
        packRes.valid && packRes.pack
          ? (packRes.pack.documents || []).map((d) => d.rawStorage?.filename).filter(Boolean)
          : []
      );

      for (const file of files) {
        const filePath = resolveInside(docsDir, file);
        if (file.startsWith('.staging-') && file.endsWith('.tmp')) {
          const res = await this.safeUnlinkRegularFile(filePath, this.narrativesDir).catch(() => ({ unlinked: false }));
          if (res.unlinked) report.stagingRemoved += 1;
          if (res.wasSymlink) report.symlinksRemoved += 1;
          continue;
        }

        if (!referenced.has(file)) {
          const res = await this.safeUnlinkRegularFile(filePath, this.narrativesDir).catch(() => ({ unlinked: false }));
          if (res.unlinked) report.orphansRemoved += 1;
          if (res.wasSymlink) report.symlinksRemoved += 1;
        }
      }

      if (packRes.valid && packRes.pack) {
        for (const doc of packRes.pack.documents || []) {
          try {
            await this.readVerifiedSidecarBytes(packId, doc.rawStorage.filename, doc.rawStorage.sha256);
          } catch (error) {
            report.missingSidecars.push({ packId, docId: doc.id, code: error.code || 'SIDECAR_ERROR' });
          }
        }
      }

      if (!packRes.found) {
        const remaining = await fs.readdir(docsDir).catch(() => ['nonempty']);
        if (remaining.length === 0) {
          await fs.rmdir(docsDir).catch(() => {});
          report.orphanDirsRemoved += 1;
        }
      }
    }

    return report;
  }

  async deletePack(packId) {
    return this.withPackLock(packId, async () => {
      const filePath = await this.resolvePackPath(packId);
      try {
        await fs.unlink(filePath);
      } catch (error) {
        if (error && error.code === 'ENOENT') return false;
        throw error;
      }

      const docsDir = await this.resolveDocsDir(packId);
      let dirEntries = null;
      try {
        await this.verifySafeDirectory(docsDir, false);
        dirEntries = await fs.readdir(docsDir);
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          this.logger?.warn('Failed to inspect .docs directory during pack deletion', { packId, code: error?.code });
        }
      }

      if (dirEntries) {
        const nowTs = this.now();
        let deferred = false;
        for (const name of dirEntries) {
          const key = this.leaseKey(packId, name);
          const lease = this.sidecarLeases.get(key);
          if (lease && (lease.readers > 0 || lease.writer)) {
            lease.deletePending = true;
            lease.retiredAt = lease.retiredAt ?? nowTs;
            deferred = true;
            continue;
          }
          const target = resolveInside(docsDir, name);
          await this.safeUnlinkRegularFile(target, this.narrativesDir).catch(() => {});
          this.sidecarLeases.delete(key);
        }

        if (!deferred) {
          const remaining = await fs.readdir(docsDir).catch(() => ['nonempty']);
          if (remaining.length === 0) {
            await fs.rmdir(docsDir).catch(() => {});
          }
        }
      }

      if (typeof this.onPackDeleted === 'function') {
        await this.onPackDeleted(packId);
      }

      return true;
    });
  }
}
