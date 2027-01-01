import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from './atomic.js';
import { createPackLockCoordinator } from './pack-lock.js';
import {
  PathSecurityError,
  assertNoSymlinkEscape,
  assertSafeSegment,
  ensureDir,
  resolveInside
} from './paths.js';

/**
 * Character, Integration, and SessionInitDraft persistence store (M3).
 *
 * Paths (strictly separate from Narrative Packs and M5 session runtime):
 * - data/characters/<packId>.json
 * - data/characters/<packId>.integrations.json
 * - data/characters/<packId>.drafts.json
 *
 * Coordinates all mutations with the SHARED per-pack lock coordinator so pack
 * deletion and character mutations never race.
 */

const OPEN_READ_FLAGS =
  fs.constants?.O_NOFOLLOW !== undefined
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

const makeDefaultCharsFile = (packId) => ({ schemaVersion: '1.0.0', packId, characters: [], resolutions: [], updatedAt: null });
const makeDefaultIntgsFile = (packId) => ({ schemaVersion: '1.0.0', packId, integrations: [], updatedAt: null });
const makeDefaultDraftsFile = (packId) => ({ schemaVersion: '1.0.0', packId, drafts: [], updatedAt: null });

export class CharactersStore {
  /**
   * @param {{ characters: string, narratives: string }} layout
   * @param {{ lockCoordinator?: ReturnType<typeof createPackLockCoordinator>, logger?: any }} [options]
   */
  constructor(layout, options = {}) {
    this.charactersDir = layout.characters;
    this.narrativesDir = layout.narratives;
    this.lockCoordinator = options.lockCoordinator || createPackLockCoordinator();
    this.logger = options.logger || null;
  }

  withPackLock(packId, fn) {
    return this.lockCoordinator.withPackLock(packId, fn);
  }

  async resolveFile(packId, suffix) {
    const safeId = assertSafeSegment(String(packId || '').toLowerCase(), 'pack ID');
    await ensureDir(this.charactersDir, 0o700);
    const candidate = resolveInside(this.charactersDir, `${safeId}${suffix}`);
    return assertNoSymlinkEscape(this.charactersDir, candidate);
  }

  async safeReadJson(filePath, defaultValue, label) {
    let handle;
    try {
      handle = await fs.open(filePath, OPEN_READ_FLAGS);
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return { valid: false, data: null, error: `${label} is not a regular file.` };
      }
      const parsed = JSON.parse(await handle.readFile('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { valid: false, data: null, error: `${label} must be a JSON object.` };
      }
      return { valid: true, data: parsed, error: null };
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { valid: true, data: defaultValue, error: null };
      }
      if (error && error.code === 'ELOOP') {
        throw new PathSecurityError(`Rejected symlinked ${label}.`);
      }
      return { valid: false, data: null, error: `Corrupt ${label}: invalid JSON.` };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async readCharactersFile(packId) {
    const filePath = await this.resolveFile(packId, '.json');
    const res = await this.safeReadJson(filePath, makeDefaultCharsFile(packId), `characters store for "${packId}"`);
    if (!res.valid) {
      const err = new Error(res.error);
      err.statusCode = 422;
      err.code = 'CORRUPT_CHARACTER_STORE';
      throw err;
    }
    return {
      schemaVersion: '1.0.0',
      packId,
      characters: Array.isArray(res.data.characters) ? res.data.characters : [],
      resolutions: Array.isArray(res.data.resolutions) ? res.data.resolutions : [],
      updatedAt: res.data.updatedAt || null
    };
  }

  async writeCharactersFile(packId, data) {
    const filePath = await this.resolveFile(packId, '.json');
    const next = {
      schemaVersion: '1.0.0',
      packId,
      characters: Array.isArray(data.characters) ? data.characters : [],
      resolutions: Array.isArray(data.resolutions) ? data.resolutions : [],
      updatedAt: new Date().toISOString()
    };
    await writeJsonAtomic(filePath, next, { mode: 0o600 });
    return next;
  }

  async readIntegrationsFile(packId) {
    const filePath = await this.resolveFile(packId, '.integrations.json');
    const res = await this.safeReadJson(filePath, makeDefaultIntgsFile(packId), `integrations store for "${packId}"`);
    if (!res.valid) {
      const err = new Error(res.error);
      err.statusCode = 422;
      err.code = 'CORRUPT_INTEGRATION_STORE';
      throw err;
    }
    return {
      schemaVersion: '1.0.0',
      packId,
      integrations: Array.isArray(res.data.integrations) ? res.data.integrations : [],
      updatedAt: res.data.updatedAt || null
    };
  }

  async writeIntegrationsFile(packId, data) {
    const filePath = await this.resolveFile(packId, '.integrations.json');
    const next = {
      schemaVersion: '1.0.0',
      packId,
      integrations: Array.isArray(data.integrations) ? data.integrations : [],
      updatedAt: new Date().toISOString()
    };
    await writeJsonAtomic(filePath, next, { mode: 0o600 });
    return next;
  }

  async readDraftsFile(packId) {
    const filePath = await this.resolveFile(packId, '.drafts.json');
    const res = await this.safeReadJson(filePath, makeDefaultDraftsFile(packId), `session drafts store for "${packId}"`);
    if (!res.valid) {
      const err = new Error(res.error);
      err.statusCode = 422;
      err.code = 'CORRUPT_DRAFT_STORE';
      throw err;
    }
    return {
      schemaVersion: '1.0.0',
      packId,
      drafts: Array.isArray(res.data.drafts) ? res.data.drafts : [],
      updatedAt: res.data.updatedAt || null
    };
  }

  async writeDraftsFile(packId, data) {
    const filePath = await this.resolveFile(packId, '.drafts.json');
    const next = {
      schemaVersion: '1.0.0',
      packId,
      drafts: Array.isArray(data.drafts) ? data.drafts : [],
      updatedAt: new Date().toISOString()
    };
    await writeJsonAtomic(filePath, next, { mode: 0o600 });
    return next;
  }

  /**
   * Clean up all character, integration, and draft files belonging to a deleted pack.
   * Must be invoked inside the shared pack lock during pack deletion.
   */
  async cleanupForDeletedPack(packId) {
    const removed = [];
    for (const suffix of ['.json', '.integrations.json', '.drafts.json']) {
      const target = await this.resolveFile(packId, suffix);
      try {
        const stat = await fs.lstat(target);
        if (stat.isSymbolicLink() || stat.isFile()) {
          await fs.unlink(target);
          removed.push(path.basename(target));
        }
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          this.logger?.warn('Failed to clean up character artifact for deleted pack', { packId, suffix });
        }
      }
    }
    return removed;
  }

  /**
   * Startup reconciliation: remove orphaned character/integration/draft files whose
   * Narrative Pack no longer exists. Never touches healthy packs or corrupt pack files.
   */
  async reconcileOrphans() {
    const report = { orphansRemoved: 0, symlinksRemoved: 0 };
    let charEntries = [];
    try {
      await ensureDir(this.charactersDir, 0o700);
      charEntries = await fs.readdir(this.charactersDir, { withFileTypes: true });
    } catch {
      return report;
    }

    let narrativeFiles = new Set();
    try {
      const nEntries = await fs.readdir(this.narrativesDir, { withFileTypes: true });
      for (const e of nEntries) {
        if (e.name.endsWith('.json')) {
          narrativeFiles.add(path.basename(e.name, '.json'));
        }
      }
    } catch {
      return report;
    }

    for (const entry of charEntries) {
      const filePath = resolveInside(this.charactersDir, entry.name);
      let stat;
      try {
        stat = await fs.lstat(filePath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        await fs.unlink(filePath).catch(() => {});
        report.symlinksRemoved += 1;
        continue;
      }
      if (!stat.isFile()) continue;

      let packId = null;
      if (entry.name.startsWith('.') && entry.name.endsWith('.tmp')) {
        // Abandoned atomic temp files from crashed writes in characters dir
        await fs.unlink(filePath).catch(() => {});
        report.orphansRemoved += 1;
        continue;
      }
      if (entry.name.endsWith('.integrations.json')) packId = entry.name.slice(0, -'.integrations.json'.length);
      else if (entry.name.endsWith('.drafts.json')) packId = entry.name.slice(0, -'.drafts.json'.length);
      else if (entry.name.endsWith('.json')) packId = entry.name.slice(0, -'.json'.length);

      if (packId && !narrativeFiles.has(packId)) {
        await fs.unlink(filePath).catch(() => {});
        report.orphansRemoved += 1;
      }
    }

    return report;
  }
}
